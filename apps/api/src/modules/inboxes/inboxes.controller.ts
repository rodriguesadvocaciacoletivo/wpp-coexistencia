import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import type {
  EmbeddedSignupConfigDto,
  InboxDetailDto,
  InboxDto,
  InboxValidationDto,
  TemplateDto,
  TemplateSyncResultDto,
} from '@coexistente/shared';
import { AdminOnly } from '../../common/auth/decorators';
import { CurrentUser } from '../../common/auth/current-user';
import { clientIp } from '../../common/http/client-ip';
import { TemplatesService } from '../templates/templates.service';
import { CreateTemplateDto } from '../templates/dto/templates.dto';
import {
  CreateInboxDto,
  EmbeddedSignupInboxDto,
  SetInboxMembersDto,
  UpdateInboxDto,
  ValidateInboxDto,
} from './dto/inboxes.dto';
import { InboxesService } from './inboxes.service';

@Controller('inboxes')
export class InboxesController {
  constructor(
    private readonly inboxes: InboxesService,
    private readonly templates: TemplatesService,
  ) {}

  /** Leitura liberada a agentes — a Fase 3 lista conversas por caixa. */
  @Get()
  list(): Promise<InboxDto[]> {
    return this.inboxes.list();
  }

  // Rotas fixas antes de `:id`: o Nest casa na ordem de declaração, e
  // `embedded-signup` cairia no ParseUUIDPipe de `:id` com erro 400.

  /** App ID e Configuration ID para o popup da Meta. Sem segredos. */
  @AdminOnly()
  @Get('embedded-signup/config')
  embeddedSignupConfig(): EmbeddedSignupConfigDto {
    return this.inboxes.getEmbeddedSignupConfig();
  }

  /** Conclui o Embedded Signup: troca o `code` e cria a caixa. */
  @AdminOnly()
  @Post('embedded-signup')
  @HttpCode(HttpStatus.CREATED)
  createFromEmbeddedSignup(
    @Body() dto: EmbeddedSignupInboxDto,
    @CurrentUser('id') actorId: string,
    @Req() request: Request,
  ): Promise<InboxDetailDto> {
    return this.inboxes.createFromEmbeddedSignup(dto, {
      actorId,
      ipAddress: clientIp(request),
    });
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string): Promise<InboxDetailDto> {
    return this.inboxes.findOne(id);
  }

  /** Repete o pedido de contatos/histórico que falhou, dentro das 24h. */
  @AdminOnly()
  @Post(':id/coexistence-sync')
  @HttpCode(HttpStatus.OK)
  retryCoexistenceSync(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') actorId: string,
    @Req() request: Request,
  ): Promise<InboxDetailDto> {
    return this.inboxes.retryCoexistenceSync(id, { actorId, ipAddress: clientIp(request) });
  }

  /**
   * Confere as credenciais sem gravar nada.
   *
   * O wizard usa isto no passo anterior ao salvar, para o administrador
   * confirmar que conectou o número certo antes de criar a caixa.
   */
  @AdminOnly()
  @Post('validate')
  @HttpCode(HttpStatus.OK)
  validate(@Body() dto: ValidateInboxDto): Promise<InboxValidationDto> {
    return this.inboxes.validateCredentials(dto);
  }

  @AdminOnly()
  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(
    @Body() dto: CreateInboxDto,
    @CurrentUser('id') actorId: string,
    @Req() request: Request,
  ): Promise<InboxDetailDto> {
    return this.inboxes.create(dto, { actorId, ipAddress: clientIp(request) });
  }

  @AdminOnly()
  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateInboxDto,
    @CurrentUser('id') actorId: string,
    @Req() request: Request,
  ): Promise<InboxDetailDto> {
    return this.inboxes.update(id, dto, { actorId, ipAddress: clientIp(request) });
  }

  @AdminOnly()
  @Put(':id/members')
  setMembers(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetInboxMembersDto,
    @CurrentUser('id') actorId: string,
    @Req() request: Request,
  ): Promise<InboxDetailDto> {
    return this.inboxes.setMembers(id, dto, { actorId, ipAddress: clientIp(request) });
  }

  @AdminOnly()
  @Post(':id/revalidate')
  @HttpCode(HttpStatus.OK)
  revalidate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') actorId: string,
    @Req() request: Request,
  ): Promise<InboxDetailDto> {
    return this.inboxes.revalidate(id, { actorId, ipAddress: clientIp(request) });
  }

  @AdminOnly()
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('id') actorId: string,
    @Req() request: Request,
  ): Promise<void> {
    return this.inboxes.remove(id, { actorId, ipAddress: clientIp(request) });
  }

  // ---------------------------------------------------------------------------
  // Templates da caixa
  // ---------------------------------------------------------------------------

  /** Agentes leem os templates — a Fase 4 os usa no composer. */
  @Get(':id/templates')
  listTemplates(@Param('id', ParseUUIDPipe) id: string): Promise<TemplateDto[]> {
    return this.templates.listByInbox(id);
  }

  @AdminOnly()
  @Post(':id/sync-templates')
  @HttpCode(HttpStatus.OK)
  syncTemplates(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<TemplateSyncResultDto> {
    return this.templates.sync(id);
  }

  @AdminOnly()
  @Post(':id/templates')
  @HttpCode(HttpStatus.CREATED)
  createTemplate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateTemplateDto,
    @CurrentUser('id') actorId: string,
    @Req() request: Request,
  ): Promise<TemplateDto> {
    return this.templates.create(id, dto, { actorId, ipAddress: clientIp(request) });
  }

  @AdminOnly()
  @Delete(':id/templates/:templateId')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeTemplate(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('templateId', ParseUUIDPipe) templateId: string,
    @CurrentUser('id') actorId: string,
    @Req() request: Request,
  ): Promise<void> {
    return this.templates.remove(id, templateId, {
      actorId,
      ipAddress: clientIp(request),
    });
  }
}
