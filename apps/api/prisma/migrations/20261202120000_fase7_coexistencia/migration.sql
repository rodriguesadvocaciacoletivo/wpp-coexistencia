-- Fase 7 — coexistência (Embedded Signup + sincronização de contatos e histórico)

ALTER TABLE "inboxes"
  ADD COLUMN "coexistence_onboarded_at" TIMESTAMP(3),
  ADD COLUMN "contacts_sync_status" VARCHAR(24),
  ADD COLUMN "contacts_sync_request_id" VARCHAR(128),
  ADD COLUMN "history_sync_status" VARCHAR(24),
  ADD COLUMN "history_sync_request_id" VARCHAR(128),
  ADD COLUMN "history_sync_progress" INTEGER,
  ADD COLUMN "history_sync_error" TEXT;
