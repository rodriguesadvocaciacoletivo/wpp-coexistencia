import type { UserDto } from './users.js';

/**
 * Como o número foi conectado à plataforma.
 * Ver docs/adr/001-onboarding-duplo.md.
 */
export const INBOX_ONBOARDING_TYPES = ['manual', 'coexistence'] as const;
export type InboxOnboardingType = (typeof INBOX_ONBOARDING_TYPES)[number];

export const INBOX_CONNECTION_STATUSES = [
  'pending',
  'connected',
  'error',
] as const;
export type InboxConnectionStatus = (typeof INBOX_CONNECTION_STATUSES)[number];

export interface InboxDto {
  id: string;
  name: string;
  phoneNumber: string;
  phoneNumberId: string;
  wabaId: string;
  onboardingType: InboxOnboardingType;
  connectionStatus: InboxConnectionStatus;
  connectionError: string | null;
  lastValidatedAt: string | null;
  throughputLimitMps: number;

  verifiedName: string | null;
  qualityRating: string | null;
  messagingTier: string | null;
  wabaName: string | null;
  wabaReviewStatus: string | null;

  webhookSubscribedAt: string | null;
  /**
   * `true` quando esta API está registrada como destino dos webhooks da WABA
   * (`override_callback_uri`). `false` significa que os eventos chegam pela URL
   * configurada no painel do app no Meta Developers.
   */
  webhookOverride: boolean;
  templatesSyncedAt: string | null;
  templateCount: number;
  memberCount: number;
  createdAt: string;

  /** `business` quando o token veio do Embedded Signup. */
  tokenType: InboxTokenType;

  // --- Coexistência (Fase 7). Nulos no modo manual. --------------------------

  coexistenceOnboardedAt: string | null;
  /** Até quando a Meta aceita pedir a sincronização inicial (onboarding + 24h). */
  coexistenceSyncDeadline: string | null;
  /** Quando o histórico terminou de chegar (100%). */
  coexistenceSyncedAt: string | null;
  contactsSyncStatus: CoexistenceSyncStatus | null;
  historySyncStatus: CoexistenceSyncStatus | null;
  historySyncProgress: number | null;
  historySyncError: string | null;
}

export type InboxTokenType = 'system_user' | 'business';

export const COEXISTENCE_SYNC_STATUSES = [
  'requested',
  'in_progress',
  'received',
  'completed',
  'declined',
  'failed',
] as const;
export type CoexistenceSyncStatus = (typeof COEXISTENCE_SYNC_STATUSES)[number];

export const COEXISTENCE_SYNC_STATUS_LABELS: Record<CoexistenceSyncStatus, string> = {
  requested: 'Pedido à Meta, aguardando',
  in_progress: 'Chegando',
  received: 'Recebido',
  completed: 'Concluído',
  declined: 'Cliente não compartilhou',
  failed: 'Falhou',
};

/** Prazo da Meta para pedir a sincronização inicial após o onboarding. */
export const COEXISTENCE_SYNC_WINDOW_HOURS = 24;

/** Configuração pública do Embedded Signup, lida pela interface. */
export interface EmbeddedSignupConfigDto {
  /** `true` quando App ID, App Secret e Configuration ID estão definidos. */
  available: boolean;
  appId: string | null;
  configId: string | null;
  /** Versão da Graph API usada no `FB.init`. */
  graphVersion: string;
  /** Variáveis de ambiente que faltam, para a tela explicar o bloqueio. */
  missing: string[];
}

/** O que a interface manda à API quando o popup da Meta termina. */
export interface EmbeddedSignupInboxInput {
  /** `code` do FB.login. Vale 5 minutos. */
  code: string;
  wabaId: string;
  /** Pode faltar na coexistência: o evento da Meta às vezes só traz a WABA. */
  phoneNumberId?: string;
  businessId?: string;
  /** `true` quando o popup terminou com FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING. */
  isCoexistence: boolean;
  name: string;
  memberIds?: string[];
  registerWebhook?: boolean;
}

export interface InboxDetailDto extends InboxDto {
  members: UserDto[];
}

export interface CreateInboxInput {
  name: string;
  phoneNumber: string;
  phoneNumberId: string;
  wabaId: string;
  /** System User Token. Só trafega no sentido cliente → API. */
  token: string;
  memberIds?: string[];
  /**
   * Registra esta API como destino dos webhooks da WABA, sem passar pelo painel
   * do Meta Developers. Substitui o destino atual — ligar tira o número de
   * qualquer outro sistema que o receba hoje.
   */
  registerWebhook?: boolean;
}

export interface UpdateInboxInput {
  name?: string;
  /** Omitir preserva o token salvo. Informar revalida a conexão. */
  token?: string;
  memberIds?: string[];
  registerWebhook?: boolean;
}

/** Resultado da validação das credenciais, antes de salvar a caixa. */
export interface InboxValidationDto {
  valid: boolean;
  message: string;
  phoneNumber?: {
    displayPhoneNumber: string | null;
    verifiedName: string | null;
    qualityRating: string | null;
    codeVerificationStatus: string | null;
    platformType: string | null;
    /** `true` quando o número também está ativo no app WhatsApp Business. */
    isOnBizApp?: boolean | null;
  };
  waba?: {
    name: string | null;
    reviewStatus: string | null;
  };
  /** `true` quando o número informado pertence à WABA informada. */
  phoneBelongsToWaba?: boolean;
  templateCount?: number;
}

export const CONNECTION_STATUS_LABELS: Record<InboxConnectionStatus, string> = {
  pending: 'Aguardando validação',
  connected: 'Conectada',
  error: 'Com erro',
};

export const ONBOARDING_TYPE_LABELS: Record<InboxOnboardingType, string> = {
  manual: 'API Oficial (Cloud API)',
  coexistence: 'Coexistência',
};

/**
 * A Meta classifica a qualidade do número em verde, amarelo e vermelho.
 * Vermelho antecede restrição de envio, então merece destaque na interface.
 */
export function qualityRatingLabel(rating: string | null): string {
  switch (rating?.toUpperCase()) {
    case 'GREEN':
      return 'Alta';
    case 'YELLOW':
      return 'Média';
    case 'RED':
      return 'Baixa';
    case 'UNKNOWN':
      return 'Ainda sem dados';
    default:
      return '—';
  }
}
