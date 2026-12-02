/** Formato do webhook da WhatsApp Cloud API. Só os campos que consumimos. */

import { createHash } from 'node:crypto';

export interface WebhookPayload {
  object?: string;
  entry?: WebhookEntry[];
}

export interface WebhookEntry {
  id?: string;
  time?: number;
  changes?: WebhookChange[];
}

export interface WebhookChange {
  field?: string;
  value?: WebhookValue;
}

export interface WebhookValue {
  messaging_product?: string;
  metadata?: {
    display_phone_number?: string;
    phone_number_id?: string;
  };
  contacts?: WebhookContact[];
  messages?: WebhookMessage[];
  statuses?: WebhookStatus[];

  // message_template_status_update
  event?: string;
  message_template_id?: number | string;
  message_template_name?: string;
  message_template_language?: string;
  reason?: string;

  // --- Coexistência (Fase 7) -------------------------------------------------

  /** smb_message_echoes: o que o cliente enviou pelo app WhatsApp Business. */
  message_echoes?: WebhookEchoMessage[];
  /** history: lotes do histórico compartilhado no onboarding. */
  history?: WebhookHistoryChunk[];
  /** smb_app_state_sync: contatos da agenda do app. */
  state_sync?: WebhookStateSyncItem[];

  // account_update
  waba_info?: { waba_id?: string; owner_business_id?: string };
  /** Só existe quando o número estava em coexistência. */
  disconnection_info?: { reason?: string; initiated_by?: string };
}

export interface WebhookContact {
  wa_id?: string;
  /** Business-scoped user ID. Sempre presente, mesmo quando falta o telefone. */
  user_id?: string;
  profile?: { name?: string };
}

/** Mensagem enviada pelo app do celular, espelhada para a plataforma. */
export interface WebhookEchoMessage extends WebhookMessage {
  /** Número do contato. Pode faltar quando a Meta só conhece o BSUID. */
  to?: string;
  to_user_id?: string;
}

export interface WebhookHistoryChunk {
  metadata?: {
    /** 0 (dia 0–1), 1 (dia 1–90) ou 2 (dia 90–180). */
    phase?: number;
    /** Os lotes podem chegar fora de ordem — é isto que os ordena. */
    chunk_order?: number;
    /** 0 a 100. 100 significa que o histórico terminou de chegar. */
    progress?: number;
  };
  threads?: WebhookHistoryThread[];
  /** Presente quando o cliente recusou compartilhar (código 2593109). */
  errors?: WebhookError[];
}

export interface WebhookHistoryThread {
  /** Telefone do contato. Omitido quando a Meta não o conhece. */
  id?: string;
  context?: { wa_id?: string; user_id?: string; username?: string };
  messages?: WebhookMessage[];
}

export interface WebhookStateSyncItem {
  type?: string;
  /** `add` cobre inclusão e edição; `remove`, a exclusão na agenda. */
  action?: string;
  contact?: {
    full_name?: string;
    first_name?: string;
    phone_number?: string;
    user_id?: string;
  };
  metadata?: { timestamp?: string };
}

export interface WebhookError {
  code?: number;
  title?: string;
  message?: string;
  error_data?: { details?: string };
}

export interface WebhookMediaObject {
  id?: string;
  mime_type?: string;
  sha256?: string;
  caption?: string;
  filename?: string;
  voice?: boolean;
  animated?: boolean;
}

export interface WebhookMessage {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;

  text?: { body?: string };
  image?: WebhookMediaObject;
  video?: WebhookMediaObject;
  audio?: WebhookMediaObject;
  document?: WebhookMediaObject;
  sticker?: WebhookMediaObject;

  location?: {
    latitude?: number;
    longitude?: number;
    name?: string;
    address?: string;
  };
  contacts?: unknown[];
  reaction?: { message_id?: string; emoji?: string };
  button?: { text?: string; payload?: string };
  interactive?: Record<string, unknown>;
  context?: { id?: string; from?: string; forwarded?: boolean };

  /** Histórico: presente só nas mensagens escritas pelo contato. */
  from_user_id?: string;
  /** Histórico: status que a mensagem tinha no app (SENT, DELIVERED, READ…). */
  history_context?: { status?: string };

  errors?: Array<{ code?: number; title?: string; message?: string }>;
}

export interface WebhookStatus {
  id?: string;
  status?: string;
  timestamp?: string;
  recipient_id?: string;
  conversation?: { id?: string; expiration_timestamp?: string };
  errors?: Array<{
    code?: number;
    title?: string;
    message?: string;
    error_data?: { details?: string };
  }>;
}

/**
 * Chave de deduplicação de um evento.
 *
 * A Meta reentrega webhooks quando não recebe 200 a tempo, e o mesmo evento
 * pode chegar várias vezes. Para mensagens, o id é único e basta. Para status,
 * o mesmo id percorre sent → delivered → read, então a chave precisa do
 * status junto, senão só a primeira transição seria processada.
 */
export function buildEventKey(field: string, value: WebhookValue): string[] {
  const keys: string[] = [];

  switch (field) {
    case 'smb_message_echoes':
    case 'message_echoes':
      // Cada eco tem wamid próprio, como uma mensagem comum. O prefixo é outro
      // para não colidir com `msg:` se a Meta um dia mandar os dois.
      for (const echo of value.message_echoes ?? []) {
        if (echo.id) {
          keys.push(`echo:${echo.id}`);
        }
      }
      return keys.length > 0 ? keys : [`echo:${digest(value)}`];

    case 'history':
    case 'smb_app_state_sync':
    case 'account_update':
      // Estes eventos não têm um identificador próprio, e o resumo genérico lá
      // de baixo daria a mesma chave para todos os lotes do histórico — só o
      // primeiro seria processado. O hash do conteúdo separa lotes distintos e
      // ainda reconhece a reentrega do mesmo lote.
      return [`${field}:${digest(value)}`];
  }

  for (const message of value.messages ?? []) {
    if (message.id) {
      keys.push(`msg:${message.id}`);
    }
  }

  for (const status of value.statuses ?? []) {
    if (status.id && status.status) {
      keys.push(`st:${status.id}:${status.status}`);
    }
  }

  if (keys.length === 0) {
    // Eventos sem identificador próprio (template status, por exemplo) usam um
    // resumo do conteúdo para não serem processados em duplicidade.
    const summary = [
      field,
      value.message_template_id ?? '',
      value.message_template_name ?? '',
      value.message_template_language ?? '',
      value.event ?? '',
    ].join(':');

    keys.push(summary.slice(0, 190));
  }

  return keys;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40);
}
