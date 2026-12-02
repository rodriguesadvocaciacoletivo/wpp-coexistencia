import { describe, expect, it } from 'vitest';
import { buildEventKey, type WebhookValue } from '../webhooks/webhook.types';
import {
  describeDisconnection,
  isHistoryMessageFromContact,
  mapHistoryStatus,
} from './coexistence.mapping';

const METADATA = { display_phone_number: '5537999779978', phone_number_id: '1088366324364091' };

function historyChunk(chunkOrder: number, progress: number): WebhookValue {
  return {
    messaging_product: 'whatsapp',
    metadata: METADATA,
    history: [
      {
        metadata: { phase: 1, chunk_order: chunkOrder, progress },
        threads: [
          {
            id: '5531988887777',
            context: { wa_id: '5531988887777' },
            messages: [
              { id: `wamid.h${chunkOrder}`, timestamp: '1764600000', type: 'text', text: { body: 'oi' } },
            ],
          },
        ],
      },
    ],
  };
}

describe('buildEventKey — coexistência', () => {
  it('dá uma chave por eco, pelo wamid', () => {
    const keys = buildEventKey('smb_message_echoes', {
      metadata: METADATA,
      message_echoes: [
        { id: 'wamid.A', from: '5537999779978', to: '5531988887777', type: 'text' },
        { id: 'wamid.B', from: '5537999779978', to: '5531988887777', type: 'text' },
      ],
    });

    expect(keys).toEqual(['echo:wamid.A', 'echo:wamid.B']);
  });

  it('separa lotes diferentes do histórico', () => {
    // Antes da Fase 7 todos os lotes caíam na mesma chave genérica e só o
    // primeiro era processado — o resto era descartado como duplicado.
    const first = buildEventKey('history', historyChunk(1, 10));
    const second = buildEventKey('history', historyChunk(2, 20));

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]).not.toBe(second[0]);
  });

  it('reconhece a reentrega do mesmo lote', () => {
    expect(buildEventKey('history', historyChunk(3, 30))).toEqual(
      buildEventKey('history', historyChunk(3, 30)),
    );
  });

  it('respeita o tamanho da coluna event_key', () => {
    for (const field of ['history', 'smb_app_state_sync', 'account_update']) {
      for (const key of buildEventKey(field, historyChunk(1, 1))) {
        expect(key.length).toBeLessThanOrEqual(200);
      }
    }
  });

  it('não muda a chave das mensagens comuns', () => {
    expect(
      buildEventKey('messages', { messages: [{ id: 'wamid.X', from: '1', type: 'text' }] }),
    ).toEqual(['msg:wamid.X']);
  });
});

describe('isHistoryMessageFromContact', () => {
  it('reconhece a mensagem do contato pelo from_user_id', () => {
    expect(
      isHistoryMessageFromContact({ id: '1', from_user_id: 'BR.123' }, '5531988887777'),
    ).toBe(true);
  });

  it('reconhece a mensagem do contato pelo telefone', () => {
    expect(
      isHistoryMessageFromContact({ id: '1', from: '+55 31 98888-7777' }, '5531988887777'),
    ).toBe(true);
  });

  it('trata o resto como enviado pela empresa', () => {
    expect(
      isHistoryMessageFromContact({ id: '1', from: '5537999779978' }, '5531988887777'),
    ).toBe(false);
    expect(isHistoryMessageFromContact({ id: '1' }, '5531988887777')).toBe(false);
  });
});

describe('mapHistoryStatus', () => {
  it('traduz os status do app', () => {
    expect(mapHistoryStatus('SENT')).toBe('sent');
    expect(mapHistoryStatus('DELIVERED')).toBe('delivered');
    expect(mapHistoryStatus('READ')).toBe('read');
    expect(mapHistoryStatus('PLAYED')).toBe('read');
    expect(mapHistoryStatus('ERROR')).toBe('failed');
    expect(mapHistoryStatus('PENDING')).toBe('pending');
  });

  it('assume enviado quando o status falta', () => {
    expect(mapHistoryStatus(undefined)).toBe('sent');
  });
});

describe('describeDisconnection', () => {
  it('explica a inatividade do celular', () => {
    expect(describeDisconnection('PRIMARY_INACTIVITY')).toContain('14 dias');
  });

  it('tem texto para motivo desconhecido', () => {
    expect(describeDisconnection(undefined)).toContain('Refaça a conexão');
  });
});
