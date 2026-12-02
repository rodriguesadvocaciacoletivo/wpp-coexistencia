import type { MessageStatus } from '@prisma/client';
import type { WebhookMessage } from '../webhooks/webhook.types';

/**
 * Regras puras da coexistência, separadas do serviço para serem testáveis
 * sem banco.
 */

/** Código que a Meta usa quando o cliente não autorizou compartilhar o histórico. */
export const HISTORY_DECLINED_CODE = 2593109;

/**
 * Quem escreveu uma mensagem do histórico.
 *
 * A Meta só preenche `from_user_id` nas mensagens do contato, e o `from` delas
 * é o telefone do contato. Tudo o mais foi enviado pela empresa pelo app.
 * Conferir os dois cobre o caso em que um deles falta.
 */
export function isHistoryMessageFromContact(
  message: WebhookMessage,
  contactWaId: string,
): boolean {
  if (message.from_user_id) {
    return true;
  }

  return Boolean(message.from) && digitsOnly(message.from) === digitsOnly(contactWaId);
}

/**
 * Status de uma mensagem enviada pelo app, como veio no histórico.
 *
 * `PLAYED` é o "ouvido" do áudio — para a plataforma, é uma leitura.
 */
export function mapHistoryStatus(status: string | undefined): MessageStatus {
  switch (status?.toUpperCase()) {
    case 'PENDING':
      return 'pending';
    case 'SENT':
      return 'sent';
    case 'DELIVERED':
      return 'delivered';
    case 'READ':
    case 'PLAYED':
      return 'read';
    case 'ERROR':
      return 'failed';
    default:
      return 'sent';
  }
}

/** Textos para o administrador, por motivo de desconexão informado pela Meta. */
export function describeDisconnection(reason: string | undefined): string {
  switch (reason) {
    case 'PRIMARY_INACTIVITY':
      return 'O app WhatsApp Business ficou cerca de 14 dias sem ser aberto no celular e a Meta desconectou a coexistência. Peça ao cliente para abrir o app e refaça a conexão.';
    case 'COMPANION_INACTIVITY':
      return 'Um aparelho vinculado ao WhatsApp Business ficou cerca de 30 dias inativo e a Meta desconectou a coexistência. Refaça a conexão.';
    case 'ACCOUNT_DISCONNECTED':
      return 'O cliente desconectou a plataforma pelo app (Configurações → Conta → Plataforma Business). Refaça a conexão se ele quiser voltar.';
    case 'BUSINESS_DOWNGRADE':
      return 'O número deixou de usar o WhatsApp Business e a coexistência foi encerrada.';
    case 'CHANGE_NUMBER':
      return 'O número foi trocado no app WhatsApp Business. Conecte o número novo em uma nova caixa.';
    case 'USER_RE_REGISTERED':
      return 'O número foi registrado de novo no app (reinstalação ou aparelho novo) e a coexistência caiu. Refaça a conexão.';
    default:
      return 'A Meta removeu o acesso desta plataforma à conta do WhatsApp Business. Refaça a conexão.';
  }
}

export function digitsOnly(value: string | undefined | null): string {
  return (value ?? '').replace(/\D/g, '');
}
