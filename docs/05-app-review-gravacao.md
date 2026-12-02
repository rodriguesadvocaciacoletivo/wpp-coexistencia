# App Review — gravação dos vídeos e textos da submissão

**Data:** 2026-12-02
**Complementa:** [`02-app-review-roteiro.md`](02-app-review-roteiro.md), que explica *por que* cada evidência.
Este documento é o passo a passo de *como* gravar e o texto pronto para colar no formulário.

Regras da Meta que valem para os dois vídeos:

- **Um vídeo por permissão.** Vídeo com as duas permissões é recusado.
- **Gravação de tela, não print.** E cada vídeo precisa da descrição escrita correspondente.
- Grave a **interface do negócio** (o painel da plataforma), sem cortes que escondam etapas.
- Interface em português é aceita; as descrições abaixo estão em inglês porque é o que o revisor lê.
- Use dados de teste. Nada de conversa real de cliente na tela.

---

## Pré-requisitos (antes de apertar o REC)

| Item | Onde |
|---|---|
| Plataforma no ar, com HTTPS | Vercel (ou VPS) com a migration da Fase 7 aplicada |
| Uma caixa conectada a um número real ou ao **número de teste** da Meta | App Dashboard → WhatsApp → API Setup (o de teste funciona em Standard Access) |
| Um WhatsApp destinatário cadastrado no número de teste | API Setup → "To" → adicionar número (até 5) |
| WhatsApp Web desse destinatário aberto ao lado | Para provar a entrega |
| Webhook da plataforma configurado no app | Para os status enviado → entregue → lido aparecerem |

---

## Como gravar (Windows, com o ffmpeg já instalado)

Deixe a janela do navegador com o painel à esquerda e o WhatsApp Web à direita. Para gravar a tela
inteira:

```powershell
ffmpeg -f gdigrab -framerate 30 -i desktop -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p "$HOME\Desktop\app-review-messaging.mp4"
```

Para parar, aperte `q` na janela do terminal. Para o segundo vídeo, troque o nome do arquivo para
`app-review-management.mp4`.

---

## Vídeo 1 — `whatsapp_business_messaging` (1 a 2 minutos)

1. Mostrar a barra de endereço com a URL da plataforma e fazer login como administrador.
2. Abrir **Conversas** e mostrar as abas Minhas / Não atribuídas / Todos.
3. Do celular de teste, mandar "Olá" para o número conectado. A conversa aparece em **Não atribuídas**.
4. Abrir a conversa, clicar em **Atribuir a mim**.
5. Responder pelo campo de mensagem com um texto e enviar.
6. Mostrar a mensagem chegando no **WhatsApp Web** do destinatário.
7. Voltar ao painel e mostrar o status na bolha (enviado → entregue → lido).
8. Enviar uma imagem ou PDF e mostrar a chegada no WhatsApp.
9. Escrever uma **mensagem privada** e mostrar que ela não chega ao contato.

**Descrição para colar (whatsapp_business_messaging):**

> We are a Tech Provider. Our platform is a shared customer-service inbox for businesses that connect
> their WhatsApp Business numbers to us. We use whatsapp_business_messaging to send and receive
> messages on behalf of those businesses: incoming messages arrive through our webhook and are shown in
> the inbox; agents reply with text, media or approved templates, and we display delivery and read
> statuses. Message content is stored only to keep the conversation history for the business's own
> team. The video shows a customer message arriving in the inbox, an agent replying from our app, and
> the reply being received in the WhatsApp client.

---

## Vídeo 2 — `whatsapp_business_management` (1 a 2 minutos)

1. Abrir **Configurações → Caixas de entrada → Nova caixa** e mostrar as duas opções: API Oficial e
   **Coexistência** (é a gestão de números de clientes).
2. Voltar e abrir uma caixa já conectada: mostrar nome verificado, qualidade do número, limite de
   mensagens, conta (WABA) e status dos webhooks — tudo vindo da Graph API.
3. Clicar em **Sincronizar** templates.
4. Clicar em **Novo template**: nome `confirmacao_atendimento`, categoria Utility, idioma pt_BR, corpo
   com uma variável `{{1}}`, enviar.
5. Mostrar o template novo na lista com status **PENDING** (em análise).
6. Abrir uma conversa, clicar no botão de templates, buscar, preencher a variável e mostrar o preview.

**Descrição para colar (whatsapp_business_management):**

> We use whatsapp_business_management to manage the WhatsApp Business assets of the businesses we
> onboard as a Tech Provider: we read their WhatsApp Business Account and phone numbers (verified name,
> quality rating, messaging limit) to show connection health, subscribe our app to their account's
> webhooks, and create, list and delete message templates on their behalf. Businesses connect through
> Embedded Signup, including WhatsApp Business app users (coexistence). The video shows phone number
> details loaded from the Graph API and a message template being created in our app and submitted for
> review.

---

## Depois de enviar

- A submissão **em rascunho não é analisada** — confira que foi enviada.
- Peça só as duas permissões. Pedir permissão que o app não usa é motivo comum de recusa.
- Após a aprovação, conclua a **Access Verification** de Tech Provider para sair do limite de
  10 clientes novos por semana.
