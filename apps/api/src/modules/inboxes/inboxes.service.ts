import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Prisma, type Inbox } from '@prisma/client';
import {
  COEXISTENCE_SYNC_WINDOW_HOURS,
  type CoexistenceSyncStatus,
  type EmbeddedSignupConfigDto,
  type InboxDetailDto,
  type InboxDto,
  type InboxValidationDto,
} from '@coexistente/shared';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CryptoService } from '../../common/crypto/crypto.service';
import { AuditService } from '../../common/audit/audit.service';
import { toUserDto } from '../../common/mappers/user.mapper';
import { MetaGraphService } from '../meta/meta-graph.service';
import { MetaApiError, describeMetaError, toHttpException } from '../meta/meta.errors';
import { resolveThroughputMps, type GraphPhoneNumber } from '../meta/meta.types';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { describeDisconnection } from '../conversations/coexistence.mapping';
import type { WebhookValue } from '../webhooks/webhook.types';
import type { ActorContext } from '../users/users.service';
import { TemplatesService } from '../templates/templates.service';
import type {
  CreateInboxDto,
  EmbeddedSignupInboxDto,
  SetInboxMembersDto,
  UpdateInboxDto,
  ValidateInboxDto,
} from './dto/inboxes.dto';

type InboxWithCounts = Inbox & {
  _count?: { templates: number; members: number };
};

/** Caminho do webhook, já com o prefixo global da API. */
const WEBHOOK_PATH = '/api/webhooks/meta';

@Injectable()
export class InboxesService {
  private readonly logger = new Logger(InboxesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly meta: MetaGraphService,
    private readonly templates: TemplatesService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly realtime: RealtimeGateway,
  ) {}

  // ---------------------------------------------------------------------------
  // Leitura
  // ---------------------------------------------------------------------------

  async list(): Promise<InboxDto[]> {
    const inboxes = await this.prisma.inbox.findMany({
      where: { deletedAt: null },
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { templates: true, members: true } } },
    });

    return inboxes.map((inbox) => this.toDto(inbox));
  }

  async findOne(id: string): Promise<InboxDetailDto> {
    const inbox = await this.prisma.inbox.findFirst({
      where: { id, deletedAt: null },
      include: {
        _count: { select: { templates: true, members: true } },
        members: { include: { user: true }, orderBy: { user: { name: 'asc' } } },
      },
    });

    if (!inbox) {
      throw new NotFoundException('Caixa de entrada não encontrada.');
    }

    return {
      ...this.toDto(inbox),
      members: inbox.members.map((member) => toUserDto(member.user)),
    };
  }

  // ---------------------------------------------------------------------------
  // Validação e criação
  // ---------------------------------------------------------------------------

  /**
   * Confere as credenciais contra a Graph API antes de qualquer escrita.
   *
   * O wizard chama isto no passo anterior ao "salvar", para que o administrador
   * veja o nome do número e da empresa e confirme que conectou o ativo certo —
   * IDs numéricos de 15 dígitos são fáceis de trocar entre si.
   */
  async validateCredentials(input: ValidateInboxDto): Promise<InboxValidationDto> {
    try {
      const [phoneNumber, waba] = await Promise.all([
        this.meta.getPhoneNumber(input.phoneNumberId, input.token),
        this.meta.getWaba(input.wabaId, input.token),
      ]);

      // Cada ID isolado pode ser válido e ainda assim pertencer a empresas
      // diferentes. Sem esta conferência, a caixa é criada e só falha no
      // primeiro envio, com um erro que não aponta para a causa.
      const numbers = await this.meta.listPhoneNumbers(input.wabaId, input.token);
      const belongs = numbers.some((number) => number.id === input.phoneNumberId);

      let templateCount: number | undefined;
      try {
        templateCount = (await this.meta.listAllTemplates(input.wabaId, input.token)).length;
      } catch {
        // Não conseguir contar templates não invalida a conexão.
        templateCount = undefined;
      }

      return {
        valid: belongs,
        message: belongs
          ? 'Credenciais válidas. O número pertence à conta informada.'
          : 'O token e os IDs são válidos, mas este número não pertence à conta do WhatsApp Business informada. Confira os dois IDs.',
        phoneNumber: {
          displayPhoneNumber: phoneNumber.display_phone_number ?? null,
          verifiedName: phoneNumber.verified_name ?? null,
          qualityRating: phoneNumber.quality_rating ?? null,
          codeVerificationStatus: phoneNumber.code_verification_status ?? null,
          platformType: phoneNumber.platform_type ?? null,
          isOnBizApp: phoneNumber.is_on_biz_app ?? null,
        },
        waba: {
          name: waba.name ?? null,
          reviewStatus: waba.account_review_status ?? null,
        },
        phoneBelongsToWaba: belongs,
        templateCount,
      };
    } catch (error) {
      if (error instanceof MetaApiError) {
        return { valid: false, message: describeMetaError(error) };
      }

      throw error;
    }
  }

  /**
   * Cria a caixa de entrada no modo `manual` (Cloud API pura).
   *
   * O modo `coexistence` não passa por aqui: ele exige Embedded Signup e só
   * fica disponível após a aprovação como Tech Provider (ADR 001).
   */
  async create(input: CreateInboxDto, actor: ActorContext): Promise<InboxDetailDto> {
    const existing = await this.prisma.inbox.findUnique({
      where: { phoneNumberId: input.phoneNumberId },
    });

    if (existing && !existing.deletedAt) {
      throw new ConflictException(
        'Este número já está conectado a outra caixa de entrada.',
      );
    }

    const validation = await this.validateCredentials(input);

    if (!validation.valid) {
      throw new BadRequestException(validation.message);
    }

    const phoneNumber = await this.meta.getPhoneNumber(input.phoneNumberId, input.token);
    const waba = await this.meta.getWaba(input.wabaId, input.token);

    const data = {
      name: input.name,
      phoneNumber: input.phoneNumber,
      phoneNumberId: input.phoneNumberId,
      wabaId: input.wabaId,
      tokenEncrypted: this.crypto.encrypt(input.token),
      tokenType: 'system_user' as const,
      onboardingType: 'manual' as const,
      connectionStatus: 'connected' as const,
      connectionError: null,
      lastValidatedAt: new Date(),
      throughputLimitMps: resolveThroughputMps(phoneNumber, false),
      verifiedName: phoneNumber.verified_name ?? null,
      qualityRating: phoneNumber.quality_rating ?? null,
      messagingTier: phoneNumber.messaging_limit_tier ?? null,
      wabaName: waba.name ?? null,
      wabaReviewStatus: waba.account_review_status ?? null,
      deletedAt: null,
    };

    // Reaproveita o registro de uma caixa excluída para o mesmo número, em vez
    // de violar a unicidade de phone_number_id.
    const inbox = existing
      ? await this.prisma.inbox.update({ where: { id: existing.id }, data })
      : await this.prisma.inbox.create({ data });

    if (input.memberIds?.length) {
      await this.replaceMembers(inbox.id, input.memberIds);
    }

    // Assinatura de webhooks e sync de templates não abortam a criação: a caixa
    // conectada com sync pendente é um estado recuperável por um clique, e
    // desfazer tudo aqui obrigaria o administrador a repetir o wizard inteiro.
    await this.subscribeWebhooks(
      inbox.id,
      input.wabaId,
      input.token,
      input.registerWebhook ?? false,
    );
    await this.syncTemplatesQuietly(inbox.id);

    await this.audit.record({
      userId: actor.actorId,
      action: 'inbox.created',
      entity: 'inbox',
      entityId: inbox.id,
      metadata: {
        name: inbox.name,
        phoneNumberId: inbox.phoneNumberId,
        wabaId: inbox.wabaId,
        onboardingType: inbox.onboardingType,
      },
      ipAddress: actor.ipAddress,
    });

    return this.findOne(inbox.id);
  }

  // ---------------------------------------------------------------------------
  // Embedded Signup e coexistência (Fase 7)
  // ---------------------------------------------------------------------------

  /**
   * O que a interface precisa para abrir o popup da Meta.
   *
   * App ID e Configuration ID não são segredo — vão para o JavaScript da
   * página de qualquer jeito. O App Secret nunca sai daqui; só se informa se
   * ele existe, porque sem ele a troca do `code` falha no final do fluxo.
   */
  getEmbeddedSignupConfig(): EmbeddedSignupConfigDto {
    const appId = this.config.get<string>('META_APP_ID')?.trim() || null;
    const configId = this.config.get<string>('META_EMBEDDED_SIGNUP_CONFIG_ID')?.trim() || null;
    const hasSecret = Boolean(this.config.get<string>('META_APP_SECRET')?.trim());

    const missing = [
      ...(appId ? [] : ['META_APP_ID']),
      ...(hasSecret ? [] : ['META_APP_SECRET']),
      ...(configId ? [] : ['META_EMBEDDED_SIGNUP_CONFIG_ID']),
    ];

    return {
      available: missing.length === 0,
      appId,
      configId,
      graphVersion: this.meta.apiVersion,
      missing,
    };
  }

  /**
   * Cria a caixa a partir do Embedded Signup.
   *
   * O caminho principal é a coexistência: o número segue no app do celular e
   * a Meta confirma com `is_on_biz_app`. Um número que já está na Cloud API
   * também pode vir por aqui (evento FINISH comum) e vira uma caixa `manual`
   * com token de negócio. Número novo, que ainda precisaria de registro com
   * PIN, fica fora — o wizard manual já cobre esse caso.
   */
  async createFromEmbeddedSignup(
    input: EmbeddedSignupInboxDto,
    actor: ActorContext,
  ): Promise<InboxDetailDto> {
    const config = this.getEmbeddedSignupConfig();
    const appSecret = this.config.get<string>('META_APP_SECRET')?.trim();

    if (!config.available || !config.appId || !appSecret) {
      throw new BadRequestException(
        `O Embedded Signup não está configurado nesta instalação. Defina: ${config.missing.join(', ')}.`,
      );
    }

    let token: string;

    try {
      token = (await this.meta.exchangeCodeForToken(input.code, config.appId, appSecret))
        .access_token;
    } catch (error) {
      if (error instanceof MetaApiError) {
        throw new BadRequestException(
          `A Meta recusou o código de autorização (${describeMetaError(error)}). O código vale só 5 minutos — refaça a conexão.`,
        );
      }

      throw error;
    }

    const phoneNumber = await this.pickSignupPhoneNumber(input, token);
    const waba = await this.meta.getWaba(input.wabaId, token);

    // O evento do popup diz que o fluxo foi o de coexistência; a Graph API diz
    // se o número de fato segue no app. Qualquer um dos dois basta — a Meta
    // pode levar alguns minutos para refletir `is_on_biz_app` logo após o FINISH.
    const isCoexistence = input.isCoexistence || phoneNumber.is_on_biz_app === true;

    // Número novo (fora do app WhatsApp Business): o Provedor de Tecnologia
    // registra na Cloud API logo após o Embedded Signup. O PIN de duas etapas
    // é gerado aqui e não é guardado — se um dia for preciso, a empresa o
    // redefine no WhatsApp Manager.
    if (!isCoexistence && phoneNumber.platform_type !== 'CLOUD_API') {
      const pin = String(randomInt(0, 1_000_000)).padStart(6, '0');

      try {
        await this.meta.registerPhoneNumber(phoneNumber.id, token, pin);
      } catch (error) {
        if (error instanceof MetaApiError) {
          throw new BadRequestException(
            `A Meta não aceitou registrar o número na Cloud API (${describeMetaError(error)}).`,
          );
        }

        throw error;
      }
    }

    const existing = await this.prisma.inbox.findUnique({
      where: { phoneNumberId: phoneNumber.id },
    });

    if (existing && !existing.deletedAt) {
      throw new ConflictException('Este número já está conectado a outra caixa de entrada.');
    }

    const now = new Date();

    const data = {
      name: input.name,
      phoneNumber: phoneNumber.display_phone_number ?? phoneNumber.id,
      phoneNumberId: phoneNumber.id,
      wabaId: input.wabaId,
      tokenEncrypted: this.crypto.encrypt(token),
      tokenType: 'business' as const,
      onboardingType: isCoexistence ? ('coexistence' as const) : ('manual' as const),
      connectionStatus: 'connected' as const,
      connectionError: null,
      lastValidatedAt: now,
      throughputLimitMps: resolveThroughputMps(phoneNumber, isCoexistence),
      verifiedName: phoneNumber.verified_name ?? null,
      qualityRating: phoneNumber.quality_rating ?? null,
      messagingTier: phoneNumber.messaging_limit_tier ?? null,
      wabaName: waba.name ?? null,
      wabaReviewStatus: waba.account_review_status ?? null,
      coexistenceOnboardedAt: isCoexistence ? now : null,
      coexistenceSyncedAt: null,
      contactsSyncStatus: null,
      contactsSyncRequestId: null,
      historySyncStatus: null,
      historySyncRequestId: null,
      historySyncProgress: null,
      historySyncError: null,
      deletedAt: null,
    };

    const inbox = existing
      ? await this.prisma.inbox.update({ where: { id: existing.id }, data })
      : await this.prisma.inbox.create({ data });

    if (input.memberIds?.length) {
      await this.replaceMembers(inbox.id, input.memberIds);
    }

    // Assinar antes de pedir a sincronização: os dados do histórico e da
    // agenda chegam por webhook, e sem a assinatura eles se perdem — e o
    // pedido só pode ser feito uma vez.
    await this.subscribeWebhooks(inbox.id, input.wabaId, token, input.registerWebhook ?? false);

    if (isCoexistence) {
      await this.requestInitialSync(inbox.id, phoneNumber.id, token);
    }

    await this.syncTemplatesQuietly(inbox.id);

    await this.audit.record({
      userId: actor.actorId,
      action: 'inbox.created',
      entity: 'inbox',
      entityId: inbox.id,
      metadata: {
        name: inbox.name,
        phoneNumberId: inbox.phoneNumberId,
        wabaId: inbox.wabaId,
        onboardingType: inbox.onboardingType,
        via: 'embedded_signup',
        businessId: input.businessId ?? null,
      },
      ipAddress: actor.ipAddress,
    });

    return this.findOne(inbox.id);
  }

  /**
   * Pede de novo a sincronização que falhou, enquanto a janela de 24h vale.
   *
   * Só repete o que não foi aceito pela Meta: um pedido aceito não pode ser
   * refeito — a Meta permite um único por onboarding.
   */
  async retryCoexistenceSync(id: string, actor: ActorContext): Promise<InboxDetailDto> {
    const inbox = await this.requireInbox(id);

    if (inbox.onboardingType !== 'coexistence' || !inbox.coexistenceOnboardedAt) {
      throw new BadRequestException('Esta caixa não está em coexistência.');
    }

    const deadline = syncDeadline(inbox.coexistenceOnboardedAt);

    if (Date.now() > deadline.getTime()) {
      throw new BadRequestException(
        'O prazo de 24h da Meta para sincronizar contatos e histórico já passou. Para tentar de novo, o cliente precisa desconectar a plataforma no app e refazer a coexistência.',
      );
    }

    await this.requestInitialSync(
      inbox.id,
      inbox.phoneNumberId,
      this.crypto.decrypt(inbox.tokenEncrypted),
    );

    await this.audit.record({
      userId: actor.actorId,
      action: 'inbox.coexistence_sync_retried',
      entity: 'inbox',
      entityId: id,
      ipAddress: actor.ipAddress,
    });

    return this.findOne(id);
  }

  /**
   * Trata `account_update`. O que importa aqui é a Meta avisar que tirou o
   * acesso — em coexistência isso acontece sozinho, por exemplo quando o app
   * do celular fica duas semanas sem ser aberto.
   */
  async applyAccountUpdate(value: WebhookValue, entryId: string | null): Promise<void> {
    const event = value.event ?? '';
    const wabaIds = [value.waba_info?.waba_id, entryId].filter(
      (candidate): candidate is string => Boolean(candidate),
    );

    if (wabaIds.length === 0) {
      return;
    }

    const inboxes = await this.prisma.inbox.findMany({
      where: { wabaId: { in: wabaIds }, deletedAt: null },
    });

    if (inboxes.length === 0) {
      return;
    }

    if (event === 'PARTNER_REMOVED' || event === 'ACCOUNT_OFFBOARDED') {
      const reason = describeDisconnection(value.disconnection_info?.reason);

      for (const inbox of inboxes) {
        await this.markAsFailed(inbox.id, reason);
        this.realtime.emitInboxConnectionChanged(inbox.id);
      }

      return;
    }

    if (event === 'ACCOUNT_RECONNECTED') {
      for (const inbox of inboxes) {
        await this.revalidate(inbox.id);
        this.realtime.emitInboxConnectionChanged(inbox.id);
      }

      return;
    }

    this.logger.log(`account_update "${event}" recebido para a WABA ${wabaIds[0]}.`);
  }

  /**
   * Qual número da WABA o cliente conectou.
   *
   * O evento de coexistência às vezes traz só a WABA. Com um número só, não há
   * dúvida; com vários, escolher o primeiro conectaria o número errado em
   * silêncio — melhor recusar e explicar.
   */
  private async pickSignupPhoneNumber(
    input: EmbeddedSignupInboxDto,
    token: string,
  ): Promise<GraphPhoneNumber> {
    const numbers = await this.meta.listPhoneNumbers(input.wabaId, token);

    if (numbers.length === 0) {
      throw new BadRequestException(
        'A conta do WhatsApp Business conectada não tem nenhum número. Refaça a conexão escolhendo o número no popup da Meta.',
      );
    }

    const picked = input.phoneNumberId
      ? numbers.find((number) => number.id === input.phoneNumberId)
      : numbers.length === 1
        ? numbers[0]
        : undefined;

    if (!picked) {
      throw new BadRequestException(
        input.phoneNumberId
          ? 'O número informado pela Meta não pertence à conta conectada.'
          : 'A conta conectada tem mais de um número e a Meta não informou qual foi escolhido. Conecte pela opção manual informando o ID do número.',
      );
    }

    // A listagem pode vir sem alguns campos; a leitura direta é a completa.
    return this.meta.getPhoneNumber(picked.id, token);
  }

  /**
   * Pede contatos e histórico à Meta. Cada pedido é independente: a falha de
   * um não impede o outro, e o que foi aceito não é pedido de novo.
   */
  private async requestInitialSync(
    inboxId: string,
    phoneNumberId: string,
    token: string,
  ): Promise<void> {
    const inbox = await this.prisma.inbox.findUniqueOrThrow({ where: { id: inboxId } });
    const changes: Prisma.InboxUpdateInput = {};

    if (!inbox.contactsSyncRequestId) {
      try {
        const response = await this.meta.requestSmbAppData(
          phoneNumberId,
          token,
          'smb_app_state_sync',
        );
        changes.contactsSyncStatus = 'requested' satisfies CoexistenceSyncStatus;
        changes.contactsSyncRequestId = response.request_id ?? 'aceito';
      } catch (error) {
        changes.contactsSyncStatus = 'failed' satisfies CoexistenceSyncStatus;
        this.logger.warn(
          `Caixa ${inboxId}: pedido de sincronização de contatos falhou — ${describeUnknown(error)}`,
        );
      }
    }

    if (!inbox.historySyncRequestId) {
      try {
        const response = await this.meta.requestSmbAppData(phoneNumberId, token, 'history');
        changes.historySyncStatus = 'requested' satisfies CoexistenceSyncStatus;
        changes.historySyncRequestId = response.request_id ?? 'aceito';
        changes.historySyncError = null;
      } catch (error) {
        changes.historySyncStatus = 'failed' satisfies CoexistenceSyncStatus;
        changes.historySyncError = describeUnknown(error).slice(0, 500);
        this.logger.warn(
          `Caixa ${inboxId}: pedido de sincronização do histórico falhou — ${describeUnknown(error)}`,
        );
      }
    }

    if (Object.keys(changes).length > 0) {
      await this.prisma.inbox.update({ where: { id: inboxId }, data: changes });
    }
  }

  // ---------------------------------------------------------------------------
  // Atualização
  // ---------------------------------------------------------------------------

  async update(
    id: string,
    input: UpdateInboxDto,
    actor: ActorContext,
  ): Promise<InboxDetailDto> {
    const inbox = await this.requireInbox(id);

    const changes: Prisma.InboxUpdateInput = {};

    if (input.name) {
      changes.name = input.name;
    }

    // Trocar o token revalida a conexão — aceitar um token novo sem conferir
    // deixaria a caixa marcada como conectada sobre uma credencial inválida.
    if (input.token) {
      const validation = await this.validateCredentials({
        phoneNumberId: inbox.phoneNumberId,
        wabaId: inbox.wabaId,
        token: input.token,
      });

      if (!validation.valid) {
        throw new BadRequestException(validation.message);
      }

      changes.tokenEncrypted = this.crypto.encrypt(input.token);
      changes.connectionStatus = 'connected';
      changes.connectionError = null;
      changes.lastValidatedAt = new Date();
    }

    await this.prisma.inbox.update({ where: { id }, data: changes });

    if (input.memberIds) {
      await this.replaceMembers(id, input.memberIds);
    }

    // Reassina quando o token muda ou quando o administrador liga/desliga o
    // registro automático. No segundo caso o token salvo serve: ele acabou de
    // ser validado ou já estava em uso.
    const overrideChanged =
      input.registerWebhook !== undefined &&
      input.registerWebhook !== inbox.webhookOverride;

    if (input.token || overrideChanged) {
      const token = input.token ?? this.crypto.decrypt(inbox.tokenEncrypted);
      const useOverride = input.registerWebhook ?? inbox.webhookOverride;

      await this.subscribeWebhooks(id, inbox.wabaId, token, useOverride);
    }

    if (input.token) {
      await this.syncTemplatesQuietly(id);
    }

    await this.audit.record({
      userId: actor.actorId,
      action: 'inbox.updated',
      entity: 'inbox',
      entityId: id,
      metadata: {
        nameChanged: Boolean(input.name),
        tokenRotated: Boolean(input.token),
        ...(overrideChanged ? { webhookOverride: input.registerWebhook } : {}),
      },
      ipAddress: actor.ipAddress,
    });

    return this.findOne(id);
  }

  async setMembers(
    id: string,
    input: SetInboxMembersDto,
    actor: ActorContext,
  ): Promise<InboxDetailDto> {
    await this.requireInbox(id);

    if (input.userIds.length > 0) {
      const found = await this.prisma.user.count({
        where: { id: { in: input.userIds } },
      });

      if (found !== input.userIds.length) {
        throw new BadRequestException('Um ou mais agentes informados não existem.');
      }
    }

    await this.replaceMembers(id, input.userIds);

    await this.audit.record({
      userId: actor.actorId,
      action: 'inbox.members_updated',
      entity: 'inbox',
      entityId: id,
      metadata: { memberCount: input.userIds.length },
      ipAddress: actor.ipAddress,
    });

    return this.findOne(id);
  }

  /** Revalida a conexão contra a Graph API e atualiza os dados espelhados. */
  async revalidate(id: string, actor?: ActorContext): Promise<InboxDetailDto> {
    const inbox = await this.requireInbox(id);
    const token = this.crypto.decrypt(inbox.tokenEncrypted);

    try {
      const [phoneNumber, waba] = await Promise.all([
        this.meta.getPhoneNumber(inbox.phoneNumberId, token),
        this.meta.getWaba(inbox.wabaId, token),
      ]);

      await this.prisma.inbox.update({
        where: { id },
        data: {
          connectionStatus: 'connected',
          connectionError: null,
          lastValidatedAt: new Date(),
          throughputLimitMps: resolveThroughputMps(
            phoneNumber,
            inbox.onboardingType === 'coexistence',
          ),
          verifiedName: phoneNumber.verified_name ?? null,
          qualityRating: phoneNumber.quality_rating ?? null,
          messagingTier: phoneNumber.messaging_limit_tier ?? null,
          wabaName: waba.name ?? null,
          wabaReviewStatus: waba.account_review_status ?? null,
        },
      });
    } catch (error) {
      if (error instanceof MetaApiError) {
        await this.markAsFailed(id, describeMetaError(error));

        if (actor) {
          throw toHttpException(error);
        }
      } else {
        throw error;
      }
    }

    return this.findOne(id);
  }

  /** Soft delete: histórico e conversas seguem consultáveis. */
  async remove(id: string, actor: ActorContext): Promise<void> {
    const inbox = await this.requireInbox(id);

    await this.prisma.inbox.update({
      where: { id },
      data: { deletedAt: new Date(), connectionStatus: 'pending' },
    });

    await this.audit.record({
      userId: actor.actorId,
      action: 'inbox.deleted',
      entity: 'inbox',
      entityId: id,
      metadata: { name: inbox.name, phoneNumberId: inbox.phoneNumberId },
      ipAddress: actor.ipAddress,
    });
  }

  // ---------------------------------------------------------------------------
  // Apoio
  // ---------------------------------------------------------------------------

  /** Token em claro para uso interno. Nunca exposto por controller. */
  async resolveToken(id: string): Promise<string> {
    const inbox = await this.requireInbox(id);
    return this.crypto.decrypt(inbox.tokenEncrypted);
  }

  async markAsFailed(id: string, reason: string): Promise<void> {
    await this.prisma.inbox.update({
      where: { id },
      data: {
        connectionStatus: 'error',
        connectionError: reason.slice(0, 500),
        lastValidatedAt: new Date(),
      },
    });

    this.logger.warn(`Caixa ${id} marcada com erro de conexão: ${reason}`);
  }

  private async requireInbox(id: string): Promise<Inbox> {
    const inbox = await this.prisma.inbox.findFirst({
      where: { id, deletedAt: null },
    });

    if (!inbox) {
      throw new NotFoundException('Caixa de entrada não encontrada.');
    }

    return inbox;
  }

  private async replaceMembers(inboxId: string, userIds: string[]): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.inboxMember.deleteMany({ where: { inboxId } }),
      this.prisma.inboxMember.createMany({
        data: userIds.map((userId) => ({ inboxId, userId })),
      }),
    ]);
  }

  /**
   * Endereço público deste webhook, para o `override_callback_uri`.
   *
   * Devolve `null` quando não dá para usar: sem `PUBLIC_API_URL` ou apontando
   * para localhost, a Meta não consegue fazer o GET de verificação e recusaria
   * a assinatura inteira. Melhor não enviar o override do que quebrar a
   * conexão da caixa por causa de um `.env` de desenvolvimento.
   */
  private webhookCallbackUrl(): string | null {
    const configured = this.config.get<string>('PUBLIC_API_URL')?.trim();

    if (!configured) {
      return null;
    }

    let url: URL;

    try {
      url = new URL(configured);
    } catch {
      this.logger.warn(
        `PUBLIC_API_URL não é uma URL válida ("${configured}") — registro automático do webhook desabilitado.`,
      );
      return null;
    }

    const local =
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname.endsWith('.local');

    if (local || url.protocol !== 'https:') {
      return null;
    }

    // Só a origem: qualquer caminho em PUBLIC_API_URL é descartado.
    // A variável é preenchida ora com `/api` no fim, ora sem — e concatenar
    // em cima do que veio produzia `/api/api/webhooks/meta`, que a Meta
    // recusa com "Callback verification failed: HTTP Status Code = 404".
    return `${url.origin}${WEBHOOK_PATH}`;
  }

  private async subscribeWebhooks(
    inboxId: string,
    wabaId: string,
    token: string,
    useOverride: boolean,
  ): Promise<void> {
    const callbackUrl = useOverride ? this.webhookCallbackUrl() : null;
    const verifyToken = this.config.get<string>('META_WEBHOOK_VERIFY_TOKEN');

    if (useOverride && (!callbackUrl || !verifyToken)) {
      this.logger.warn(
        `Caixa ${inboxId}: registro automático do webhook pedido, mas PUBLIC_API_URL (https, público) e META_WEBHOOK_VERIFY_TOKEN não estão configurados. Assinando sem override.`,
      );
    }

    try {
      await this.meta.subscribeApp(
        wabaId,
        token,
        callbackUrl && verifyToken
          ? { callbackUrl, verifyToken }
          : undefined,
      );

      await this.prisma.inbox.update({
        where: { id: inboxId },
        data: {
          webhookSubscribedAt: new Date(),
          webhookOverride: Boolean(callbackUrl && verifyToken),
        },
      });
    } catch (error) {
      const reason =
        error instanceof MetaApiError
          ? describeMetaError(error)
          : 'Falha ao assinar os webhooks na conta do WhatsApp Business.';

      this.logger.error(`Caixa ${inboxId}: ${reason}`);

      await this.prisma.inbox.update({
        where: { id: inboxId },
        data: { connectionError: reason.slice(0, 500) },
      });
    }
  }

  private async syncTemplatesQuietly(inboxId: string): Promise<void> {
    try {
      await this.templates.sync(inboxId);
    } catch (error) {
      this.logger.warn(
        `Caixa ${inboxId}: sincronização inicial de templates falhou — ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private toDto(inbox: InboxWithCounts): InboxDto {
    return {
      id: inbox.id,
      name: inbox.name,
      phoneNumber: inbox.phoneNumber,
      phoneNumberId: inbox.phoneNumberId,
      wabaId: inbox.wabaId,
      onboardingType: inbox.onboardingType,
      connectionStatus: inbox.connectionStatus,
      connectionError: inbox.connectionError,
      lastValidatedAt: inbox.lastValidatedAt?.toISOString() ?? null,
      throughputLimitMps: inbox.throughputLimitMps,
      verifiedName: inbox.verifiedName,
      qualityRating: inbox.qualityRating,
      messagingTier: inbox.messagingTier,
      wabaName: inbox.wabaName,
      wabaReviewStatus: inbox.wabaReviewStatus,
      webhookSubscribedAt: inbox.webhookSubscribedAt?.toISOString() ?? null,
      webhookOverride: inbox.webhookOverride,
      templatesSyncedAt: inbox.templatesSyncedAt?.toISOString() ?? null,
      templateCount: inbox._count?.templates ?? 0,
      memberCount: inbox._count?.members ?? 0,
      createdAt: inbox.createdAt.toISOString(),
      tokenType: inbox.tokenType,
      coexistenceOnboardedAt: inbox.coexistenceOnboardedAt?.toISOString() ?? null,
      coexistenceSyncDeadline: inbox.coexistenceOnboardedAt
        ? syncDeadline(inbox.coexistenceOnboardedAt).toISOString()
        : null,
      coexistenceSyncedAt: inbox.coexistenceSyncedAt?.toISOString() ?? null,
      contactsSyncStatus: inbox.contactsSyncStatus as CoexistenceSyncStatus | null,
      historySyncStatus: inbox.historySyncStatus as CoexistenceSyncStatus | null,
      historySyncProgress: inbox.historySyncProgress,
      historySyncError: inbox.historySyncError,
      // tokenEncrypted nunca entra aqui — este mapeamento é a garantia de que
      // o token não vaza por nenhuma rota.
    };
  }
}

function syncDeadline(onboardedAt: Date): Date {
  return new Date(onboardedAt.getTime() + COEXISTENCE_SYNC_WINDOW_HOURS * 3_600_000);
}

function describeUnknown(error: unknown): string {
  if (error instanceof MetaApiError) {
    return describeMetaError(error);
  }

  return error instanceof Error ? error.message : String(error);
}
