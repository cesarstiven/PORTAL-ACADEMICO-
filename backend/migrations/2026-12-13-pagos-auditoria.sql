-- Migración Bloque 2A: trazabilidad de anulación de pagos e idempotencia en caja
-- Segura e idempotente para ejecutar directamente en Supabase SQL Editor.

ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS anulado_por INT REFERENCES usuarios(id) ON DELETE SET NULL;
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS motivo_anulacion TEXT;
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS detalle_anulado JSONB;
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100);

CREATE UNIQUE INDEX IF NOT EXISTS transacciones_idempotency_key_idx
    ON transacciones (idempotency_key) WHERE idempotency_key IS NOT NULL;
