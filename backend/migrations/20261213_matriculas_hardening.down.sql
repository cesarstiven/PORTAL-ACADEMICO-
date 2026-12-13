-- Rollback (down) de la migración 20261213_matriculas_hardening.sql

BEGIN;

-- 1. Eliminar FK matriculas.periodo -> periodos.codigo antes de eliminar periodos
ALTER TABLE matriculas DROP CONSTRAINT IF EXISTS matriculas_periodo_fkey;

-- 2. Restaurar ON DELETE CASCADE en calificaciones y asistencias
ALTER TABLE calificaciones DROP CONSTRAINT IF EXISTS calificaciones_matricula_id_fkey;
ALTER TABLE calificaciones
    ADD CONSTRAINT calificaciones_matricula_id_fkey
    FOREIGN KEY (matricula_id) REFERENCES matriculas(id) ON DELETE CASCADE;

ALTER TABLE asistencias DROP CONSTRAINT IF EXISTS asistencias_matricula_id_fkey;
ALTER TABLE asistencias
    ADD CONSTRAINT asistencias_matricula_id_fkey
    FOREIGN KEY (matricula_id) REFERENCES matriculas(id) ON DELETE CASCADE;

-- 3. Eliminar bitácora y catálogo de periodos
DROP TABLE IF EXISTS auditoria_matriculas;
DROP TABLE IF EXISTS periodos;

-- 4. Revertir columnas, constraint e índices parciales en matriculas
DROP INDEX IF EXISTS matriculas_activas_est_periodo_idx;
DROP INDEX IF EXISTS matriculas_activas_asig_idx;
ALTER TABLE matriculas DROP CONSTRAINT IF EXISTS matriculas_estado_valido;
ALTER TABLE matriculas DROP COLUMN IF EXISTS motivo_retiro;
ALTER TABLE matriculas DROP COLUMN IF EXISTS fecha_retiro;
ALTER TABLE matriculas DROP COLUMN IF EXISTS estado;

COMMIT;
