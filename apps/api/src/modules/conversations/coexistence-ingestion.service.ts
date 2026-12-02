import { Injectable, Logger } from '@nestjs/common';
import { Prisma, type Contact, type Conversation, type Inbox } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import type {
  WebhookEchoMessage,
  WebhookHistoryChunk,
  WebhookHistoryThread,
  WebhookValue,
} from '../webhooks/webhook.types';
import {
  MessageIngestionService,
  describeMessage,
  mapMessageType,
  mediaObjectOf,
  previewOf,
  timestampToDate,
} from './message-ingestion.service';
import {
  HISTORY_DECLINED_CODE,
  digitsOnly,
  isHistoryMessageFromContact,
  mapHistoryStatus,
} from './coexistence.mapping';

/** Marca, no `payload`, as mensagens que vieram da importação do histórico. */
const IMPORTED_FROM_HISTORY = 'history';

/**
 * Eventos exclusivos da coexistência (Fase 7).
 *
 * Três fontes, todas vindas do app WhatsApp Business do cliente:
 *
 * - `smb_message_echoes`: o que a equipe mandou pelo celular. Entra na
 *   conversa como saída, identificada como "enviada pelo celular".
 * - `history`: as conversas anteriores ao onboarding, em lotes.
 * - `smb_app_state_sync`: os contatos da agenda do app.
 *
 * Nenhuma delas abre ou estende a janela de 24h: a janela é da Cloud API e só
 * mensagem do contato a renova — é a regra da Meta, e mandar pelo app não
 * muda isso.
 */
@Injectable()
export class CoexistenceIngestionService {
  private readonly logger = new Logger(CoexistenceIngestionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ingestion: MessageIngestionService,
    private readonly realtime: RealtimeGateway,
  ) {}

  // ---------------------------------------------------------------------------
  // Ecos do celular
  // ---------------------------------------------------------------------------

  async ingestEchoes(value: WebhookValue): Promise<void> {
    const inbox = await this.findInbox(value, 'eco');

    if (!inbox) {
      return;
    }

    const profiles = new Map(
      (value.contacts ?? []).map((contact) => [
        contact.wa_id ?? '',
        contact.profile?.name ?? null,
      ]),
    );

    for (const echo of value.message_echoes ?? []) {
      await this.ingestEcho(inbox, echo, profiles.get(echo.to ?? '') ?? null);
    }
  }

  private async ingestEcho(
    inbox: Inbox,
    echo: WebhookEchoMessage,
    profileName: string | null,
  ): Promise<void> {
    if (!echo.id) {
      return;
    }

    // Edição e exclusão feitas no app chegam como ecos próprios. Ainda não são
    // refletidas na conversa — registrar como mensagem nova seria pior.
    if (echo.type === 'edit' || echo.type === 'revoke') {
      this.logger.log(
        `Eco de ${echo.type} na caixa "${inbox.name}" ignorado (ainda não suportado).`,
      );
      return;
    }

    if (!echo.to) {
      // Sem telefone a Meta só informa o BSUID, que não casa com nenhum contato
      // da plataforma — todos são identificados pelo número.
      this.logger.warn(
        `Eco ${echo.id} sem telefone do destinatário (só BSUID) — ignorado.`,
      );
      return;
    }

    const already = await this.prisma.message.findUnique({
      where: { waMessageId: echo.id },
      select: { id: true },
    });

    if (already) {
      return;
    }

    const contact = await this.ingestion.upsertContact(digitsOnly(echo.to), profileName);
    const conversation = await this.ingestion.upsertConversation(inbox, contact);

    const type = mapMessageType(echo.type);
    const sentAt = timestampToDate(echo.timestamp);
    const { content, payload } = describeMessage(echo, type);

    let messageId: string;

    try {
      const created = await this.prisma.message.create({
        data: {
          conversationId: conversation.id,
          direction: 'out',
          type,
          origin: 'coexistence_echo',
          status: 'sent',
          content,
          // Omitido quando vazio: grava NULL de SQL, como nas mensagens comuns.
          payload: payload ? (payload as Prisma.InputJsonValue) : undefined,
          waMessageId: echo.id,
          replyToWaId: echo.context?.id ?? null,
          createdAt: sentAt,
          sentAt,
        },
        select: { id: true },
      });

      messageId = created.id;
    } catch (error) {
      // A Meta reentrega o mesmo eco; o índice único em wa_message_id é a
      // proteção real contra duplicar a mensagem.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return;
      }

      throw error;
    }

    await this.ingestion.downloadAttachment(inbox, messageId, echo, type);

    await this.prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        lastMessageAt: sentAt,
        lastMessagePreview: previewOf(content, type),
        // Sem unreadCount e sem windowExpiresAt: quem escreveu foi a própria
        // equipe, e mensagem da empresa não abre janela na Meta.
      },
    });

    this.realtime.emitMessageCreated(conversation.id, messageId);
    this.realtime.emitConversationUpdated(conversation.id);

    this.logger.log(
      `Mensagem ${type} enviada pelo celular para ${contact.waId} na caixa "${inbox.name}".`,
    );
  }

  // ---------------------------------------------------------------------------
  // Histórico
  // ---------------------------------------------------------------------------

  async importHistory(value: WebhookValue): Promise<void> {
    const inbox = await this.findInbox(value, 'histórico');

    if (!inbox) {
      return;
    }

    for (const chunk of value.history ?? []) {
      await this.importChunk(inbox, chunk);
    }
  }

  private async importChunk(inbox: Inbox, chunk: WebhookHistoryChunk): Promise<void> {
    if (chunk.errors?.length) {
      const declined = chunk.errors.some(
        (error) => error.code === HISTORY_DECLINED_CODE,
      );
      const first = chunk.errors[0];

      await this.prisma.inbox.update({
        where: { id: inbox.id },
        data: {
          historySyncStatus: declined ? 'declined' : 'failed',
          historySyncError: declined
            ? 'O cliente optou por não compartilhar o histórico de conversas no onboarding.'
            : (first?.error_data?.details ?? first?.message ?? first?.title ?? 'A Meta não conseguiu enviar o histórico.').slice(0, 500),
        },
      });

      this.logger.warn(
        `Histórico da caixa "${inbox.name}" não será importado: ${first?.code ?? '—'} ${first?.title ?? ''}`,
      );
      return;
    }

    let imported = 0;

    for (const thread of chunk.threads ?? []) {
      imported += await this.importThread(inbox, thread);
    }

    const progress = chunk.metadata?.progress;
    const completed = typeof progress === 'number' && progress >= 100;

    // Os lotes podem chegar fora de ordem. O progresso guardado só sobe, para
    // um lote atrasado não fazer a barra andar para trás.
    const current = await this.prisma.inbox.findUnique({
      where: { id: inbox.id },
      select: { historySyncProgress: true, historySyncStatus: true },
    });

    const nextProgress = Math.max(current?.historySyncProgress ?? 0, progress ?? 0);
    const alreadyCompleted = current?.historySyncStatus === 'completed';

    await this.prisma.inbox.update({
      where: { id: inbox.id },
      data: {
        historySyncProgress: nextProgress,
        historySyncStatus: completed || alreadyCompleted ? 'completed' : 'in_progress',
        historySyncError: null,
        ...(completed && !alreadyCompleted ? { coexistenceSyncedAt: new Date() } : {}),
      },
    });

    this.logger.log(
      `Histórico da caixa "${inbox.name}": ${imported} mensagem(ns) importada(s) — fase ${chunk.metadata?.phase ?? '?'}, lote ${chunk.metadata?.chunk_order ?? '?'}, ${progress ?? '?'}%.`,
    );
  }

  /** Importa uma conversa do histórico. Devolve quantas mensagens eram novas. */
  private async importThread(
    inbox: Inbox,
    thread: WebhookHistoryThread,
  ): Promise<number> {
    const contactWaId = digitsOnly(thread.context?.wa_id ?? thread.id);

    if (!contactWaId) {
      // Sem telefone não há como casar com um contato — mesma regra dos ecos.
      return 0;
    }

    const messages = (thread.messages ?? []).filter((message) => Boolean(message.id));

    if (messages.length === 0) {
      return 0;
    }

    const contact = await this.ingestion.upsertContact(contactWaId, null);
    const conversation = await this.findOrCreateImportedConversation(inbox, contact);

    const existing = await this.prisma.message.findMany({
      where: { waMessageId: { in: messages.map((message) => message.id as string) } },
      select: { id: true, waMessageId: true, payload: true },
    });

    const known = new Map(existing.map((message) => [message.waMessageId, message]));

    let created = 0;
    let newest: { at: Date; preview: string } | null = null;
    const bulk: Prisma.MessageCreateManyInput[] = [];

    for (const message of messages) {
      const fromContact = isHistoryMessageFromContact(message, contactWaId);
      const placeholder = message.type === 'media_placeholder';
      const type = placeholder ? 'unsupported' : mapMessageType(message.type);
      const at = timestampToDate(message.timestamp);
      const described = placeholder
        ? { content: null, payload: { rawType: 'media_placeholder' } }
        : describeMessage(message, type);

      const payload = {
        ...(described.payload ?? {}),
        imported: IMPORTED_FROM_HISTORY,
      };

      const previous = known.get(message.id as string);

      if (previous) {
        // Mídia dos últimos 14 dias chega depois, num lote separado, com o
        // mesmo wamid do placeholder. Aí a mensagem é completada no lugar.
        const wasPlaceholder =
          (previous.payload as { rawType?: string } | null)?.rawType === 'media_placeholder';

        if (wasPlaceholder && !placeholder) {
          await this.prisma.message.update({
            where: { id: previous.id },
            data: {
              type,
              content: described.content,
              payload: payload as Prisma.InputJsonValue,
            },
          });

          await this.ingestion.downloadAttachment(inbox, previous.id, message, type);
        }

        continue;
      }

      const row: Prisma.MessageCreateManyInput = {
        conversationId: conversation.id,
        direction: fromContact ? 'in' : 'out',
        type,
        origin: fromContact ? 'contact' : 'coexistence_echo',
        status: fromContact ? 'delivered' : mapHistoryStatus(message.history_context?.status),
        content: described.content,
        payload: payload as Prisma.InputJsonValue,
        waMessageId: message.id,
        replyToWaId: message.context?.id ?? null,
        createdAt: at,
        ...(fromContact ? { deliveredAt: at } : { sentAt: at }),
      };

      if (mediaObjectOf(message, type)?.id) {
        // Mídia precisa do id da mensagem para virar anexo, e o createMany não
        // devolve ids. São poucas — só as dos últimos 14 dias.
        const single = await this.prisma.message.create({
          data: row as Prisma.MessageUncheckedCreateInput,
          select: { id: true },
        });
        await this.ingestion.downloadAttachment(inbox, single.id, message, type);
      } else {
        bulk.push(row);
      }

      created += 1;

      if (!newest || at > newest.at) {
        newest = {
          at,
          preview: placeholder ? '📎 Mídia do histórico' : previewOf(described.content, type),
        };
      }
    }

    if (bulk.length > 0) {
      // skipDuplicates cobre a corrida com um lote reentregue em paralelo.
      await this.prisma.message.createMany({ data: bulk, skipDuplicates: true });
    }

    // A prévia da lista só muda se o histórico trouxe algo mais recente do que
    // o que a conversa já mostra — o normal é o histórico ser mais antigo.
    if (newest && (!conversation.lastMessageAt || newest.at > conversation.lastMessageAt)) {
      await this.prisma.conversation.update({
        where: { id: conversation.id },
        data: { lastMessageAt: newest.at, lastMessagePreview: newest.preview },
      });
    }

    if (created > 0) {
      this.realtime.emitConversationUpdated(conversation.id);
    }

    return created;
  }

  /**
   * Conversa para o histórico importado.
   *
   * Quando ainda não existe, nasce **resolvida**: são conversas antigas, e
   * criá-las abertas despejaria centenas de atendimentos na fila da equipe de
   * uma vez. Se o contato escrever de novo, a ingestão normal reabre.
   */
  private async findOrCreateImportedConversation(
    inbox: Inbox,
    contact: Contact,
  ): Promise<Conversation> {
    const existing = await this.prisma.conversation.findUnique({
      where: { inboxId_contactId: { inboxId: inbox.id, contactId: contact.id } },
    });

    if (existing) {
      return existing;
    }

    try {
      const created = await this.prisma.conversation.create({
        data: {
          inboxId: inbox.id,
          contactId: contact.id,
          status: 'resolved',
          resolvedAt: new Date(),
        },
      });

      this.realtime.emitConversationCreated(created.id);
      return created;
    } catch (error) {
      // Corrida com uma mensagem ao vivo criando a mesma conversa.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return this.prisma.conversation.findUniqueOrThrow({
          where: { inboxId_contactId: { inboxId: inbox.id, contactId: contact.id } },
        });
      }

      throw error;
    }
  }

  // ---------------------------------------------------------------------------
  // Contatos da agenda
  // ---------------------------------------------------------------------------

  async applyContactSync(value: WebhookValue): Promise<void> {
    const inbox = await this.findInbox(value, 'contatos');

    if (!inbox) {
      return;
    }

    let applied = 0;

    for (const item of value.state_sync ?? []) {
      if (item.type !== 'contact') {
        continue;
      }

      const waId = digitsOnly(item.contact?.phone_number);

      if (!waId) {
        continue;
      }

      if (item.action === 'remove') {
        // Tirar alguém da agenda do celular não apaga o histórico de
        // atendimento — o contato continua existindo na plataforma.
        continue;
      }

      const name = item.contact?.full_name?.trim() || item.contact?.first_name?.trim() || null;

      const contact = await this.prisma.contact.upsert({
        where: { waId },
        create: { waId, displayName: name },
        update: {},
      });

      // O nome da agenda vira o nome de exibição só se a equipe ainda não deu
      // um. Renomear pela plataforma tem precedência sobre o celular.
      if (name && !contact.displayName) {
        await this.prisma.contact.update({
          where: { id: contact.id },
          data: { displayName: name },
        });
      }

      applied += 1;
    }

    await this.prisma.inbox.update({
      where: { id: inbox.id },
      data: { contactsSyncStatus: 'received' },
    });

    this.logger.log(
      `Agenda do app sincronizada na caixa "${inbox.name}": ${applied} contato(s).`,
    );
  }

  // ---------------------------------------------------------------------------
  // Apoio
  // ---------------------------------------------------------------------------

  private async findInbox(value: WebhookValue, what: string): Promise<Inbox | null> {
    const phoneNumberId = value.metadata?.phone_number_id;

    if (!phoneNumberId) {
      this.logger.warn(`Evento de ${what} sem phone_number_id — ignorado.`);
      return null;
    }

    const inbox = await this.prisma.inbox.findFirst({
      where: { phoneNumberId, deletedAt: null },
    });

    if (!inbox) {
      this.logger.warn(
        `Evento de ${what} para o número ${phoneNumberId}, que não tem caixa de entrada ativa.`,
      );
    }

    return inbox;
  }
}
