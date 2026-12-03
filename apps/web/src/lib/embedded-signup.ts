import type { EmbeddedSignupConfigDto } from '@coexistente/shared';

/**
 * Embedded Signup da Meta (Fase 7).
 *
 * O popup entrega duas coisas, por caminhos diferentes e sem ordem garantida:
 * o `code` de autorização chega na callback do `FB.login`, e a conta escolhida
 * (WABA, número) chega por `postMessage` da janela do Facebook. Só dá para
 * concluir com as duas na mão.
 */

declare global {
  interface Window {
    FB?: FacebookSdk;
    fbAsyncInit?: () => void;
  }
}

interface FacebookSdk {
  init(options: Record<string, unknown>): void;
  login(
    callback: (response: { authResponse?: { code?: string } | null; error?: string }) => void,
    options: Record<string, unknown>,
  ): void;
}

export interface EmbeddedSignupResult {
  code: string;
  wabaId: string;
  phoneNumberId?: string;
  businessId?: string;
  /** O popup terminou pelo fluxo do app WhatsApp Business. */
  isCoexistence: boolean;
}

const SDK_URL = 'https://connect.facebook.net/pt_BR/sdk.js';
const COEXISTENCE_FINISH = 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING';

/** Eventos que encerram o fluxo sem um número que a plataforma saiba usar. */
const UNSUPPORTED_FINISH = ['FINISH_ONLY_WABA', 'FINISH_OBO_MIGRATION', 'FINISH_GRANT_ONLY_API_ACCESS'];

let sdkPromise: Promise<void> | null = null;

/**
 * Carrega o SDK antes do clique.
 *
 * O navegador só deixa abrir popup logo depois de um gesto do usuário. Se o
 * clique ainda tiver de esperar o download do SDK, o popup da Meta é bloqueado
 * — por isso a tela chama isto ao abrir, e o clique encontra tudo pronto.
 */
export function preloadEmbeddedSignupSdk(config: EmbeddedSignupConfigDto): void {
  if (config.available && config.appId) {
    void loadSdk(config).catch(() => {
      // O erro reaparece, com mensagem, quando o usuário clicar em conectar.
    });
  }
}

function loadSdk(config: EmbeddedSignupConfigDto): Promise<void> {
  if (sdkPromise) {
    return sdkPromise;
  }

  sdkPromise = new Promise<void>((resolve, reject) => {
    window.fbAsyncInit = () => {
      window.FB?.init({
        appId: config.appId,
        autoLogAppEvents: true,
        xfbml: false,
        version: config.graphVersion,
      });
      resolve();
    };

    const script = document.createElement('script');
    script.src = SDK_URL;
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      sdkPromise = null;
      reject(
        new Error(
          'Não foi possível carregar o SDK do Facebook. Confira se um bloqueador de anúncios ou rastreadores não está impedindo connect.facebook.net.',
        ),
      );
    };

    document.body.appendChild(script);
  });

  return sdkPromise;
}

/**
 * Abre o popup e espera o cliente concluir.
 *
 * Resolve `null` quando o cliente fecha ou cancela — não é erro, é desistência.
 * Rejeita com uma mensagem legível em qualquer falha real.
 */
export async function runEmbeddedSignup(
  config: EmbeddedSignupConfigDto,
): Promise<EmbeddedSignupResult | null> {
  if (!config.available || !config.appId || !config.configId) {
    throw new Error('O Embedded Signup não está configurado nesta instalação.');
  }

  await loadSdk(config);

  return new Promise<EmbeddedSignupResult | null>((resolve, reject) => {
    let code: string | null = null;
    let business: { wabaId: string; phoneNumberId?: string; businessId?: string } | null = null;
    let isCoexistence = false;
    let settled = false;

    const settle = (outcome: () => void): void => {
      if (settled) {
        return;
      }

      settled = true;
      window.removeEventListener('message', onMessage);
      outcome();
    };

    const resolveIfReady = (): void => {
      if (code && business) {
        const result: EmbeddedSignupResult = { code, ...business, isCoexistence };
        settle(() => resolve(result));
      }
    };

    function onMessage(event: MessageEvent): void {
      // Só a janela do Facebook fala com este listener. Qualquer outra origem
      // poderia forjar uma WABA e fazer a plataforma conectar a conta errada.
      let origin: URL;

      try {
        origin = new URL(event.origin);
      } catch {
        return;
      }

      if (origin.hostname !== 'facebook.com' && !origin.hostname.endsWith('.facebook.com')) {
        return;
      }

      let data: { type?: string; event?: string; data?: Record<string, unknown> };

      try {
        data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
      } catch {
        return;
      }

      if (data?.type !== 'WA_EMBEDDED_SIGNUP' || typeof data.event !== 'string') {
        return;
      }

      const payload = data.data ?? {};

      if (data.event === 'FINISH' || data.event === COEXISTENCE_FINISH) {
        // Fica com o primeiro: um FINISH de coexistência não pode ser
        // sobrescrito por um FINISH comum que chegue depois.
        if (business) {
          return;
        }

        // Versão 5: a conta vem em `messaging_account_ids` (substitui
        // `waba_id`, mesmo ID) e `is_on_biz_app` diz se é coexistência.
        // `waba_id` continua aceito por segurança.
        const accountIds = Array.isArray(payload.messaging_account_ids)
          ? payload.messaging_account_ids.filter((id): id is string => typeof id === 'string' && id !== '')
          : [];
        const wabaId = asText(payload.waba_id) ?? accountIds[0];

        if (!wabaId) {
          settle(() => reject(new Error('A Meta concluiu o fluxo sem informar a conta do WhatsApp Business.')));
          return;
        }

        business = {
          wabaId,
          phoneNumberId: asText(payload.phone_number_id),
          businessId: asText(payload.business_id),
        };
        isCoexistence = data.event === COEXISTENCE_FINISH || payload.is_on_biz_app === true;
        resolveIfReady();
        return;
      }

      if (UNSUPPORTED_FINISH.includes(data.event)) {
        settle(() =>
          reject(new Error('O fluxo terminou sem conectar um número de telefone. Refaça escolhendo um número.')),
        );
        return;
      }

      const errorMessage = asText(payload.error_message);

      if (data.event.toUpperCase() === 'ERROR' || (data.event === 'CANCEL' && errorMessage)) {
        settle(() => reject(new Error(errorMessage || 'A Meta informou um erro no fluxo de conexão.')));
        return;
      }

      if (data.event === 'CANCEL') {
        settle(() => resolve(null));
      }
    }

    window.addEventListener('message', onMessage);

    window.FB?.login(
      (response) => {
        const authCode = response.authResponse?.code;

        if (authCode) {
          code = authCode;
          resolveIfReady();

          // O code vale 5 minutos. Se a conta escolhida não chegar logo, é
          // melhor avisar do que deixar o botão girando até o code vencer.
          window.setTimeout(() => {
            if (!business) {
              settle(() =>
                reject(new Error('A Meta autorizou, mas não informou qual conta foi conectada. Refaça a conexão.')),
              );
            }
          }, 30_000);
          return;
        }

        if (response.error) {
          settle(() => reject(new Error(String(response.error))));
          return;
        }

        // Sem code e sem erro: o popup foi fechado.
        settle(() => resolve(null));
      },
      {
        config_id: config.configId,
        response_type: 'code',
        override_default_response_type: true,
        // Versão 5 do Embedded Signup. As versões 2 e 3 (featureType +
        // sessionInfoVersion '3') ficaram obsoletas em 15/10/2026: com elas a
        // Meta abre o fluxo comum e recusa número do app WhatsApp Business
        // ("o app desse parceiro ainda não foi configurado...", #3441107).
        // Na v5 a coexistência vem ligada por padrão.
        extras: {
          setup: {},
          version: 'v5',
        },
      },
    );
  });
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
