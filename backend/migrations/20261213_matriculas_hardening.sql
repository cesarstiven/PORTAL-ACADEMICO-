-- Migración atómica: Endurecimiento de matrículas, periodos y auditoría (idempotente)
-- Nota: Mantiene intacta la restricción UNIQUE (estudiante_id, asignatura_id, periodo)
--       (matriculas_estudiante_asignatura_periodo_key).

BEGIN;

-- 1. Estado lógico y trazabilidad de retiro en matriculas
ALTER TABLE matriculas ADD COLUMN IF NOT EXISTS estado VARCHAR(12) NOT NULL DEFAULT 'activa';
ALTER TABLE matriculas ADD COLUMN IF NOT EXISTS fecha_retiro TIMESTAMPTZ;
ALTER TABLE matriculas ADD COLUMN IF NOT EXISTS motivo_retiro VARCHAR(200);
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'matriculas_estado_valido') THEN
        ALTER TABLE matriculas ADD CONSTRAINT matriculas_estado_valido CHECK (estado IN ('activa', 'retirada'));
    END IF;
END $$;
CREATE INDEX IF NOT EXISTS matriculas_activas_est_periodo_idx ON matriculas (estudiante_id, periodo) WHERE estado = 'activa';
CREATE INDEX IF NOT EXISTS matriculas_activas_asig_idx ON matriculas (asignatura_id) WHERE estado = 'activa';

-- 2. Defensa en BD: cambiar FKs de calificaciones y asistencias de ON DELETE CASCADE a ON DELETE RESTRICT
DO $$
DECLARE fk_name TEXT;
BEGIN
    FOR fk_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND t.relname = 'calificaciones' AND a.attname = 'matricula_id'
    LOOP
        EXECUTE format('ALTER TABLE calificaciones DROP CONSTRAINT %I', fk_name);
    END LOOP;
    ALTER TABLE calificaciones
        ADD CONSTRAINT calificaciones_matricula_id_fkey
        FOREIGN KEY (matricula_id) REFERENCES matriculas(id) ON DELETE RESTRICT;

    FOR fk_name IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND t.relname = 'asistencias' AND a.attname = 'matricula_id'
    LOOP
        EXECUTE format('ALTER TABLE asistencias DROP CONSTRAINT %I', fk_name);
    END LOOP;
    ALTER TABLE asistencias
        ADD CONSTRAINT asistencias_matricula_id_fkey
        FOREIGN KEY (matricula_id) REFERENCES matriculas(id) ON DELETE RESTRICT;
END $$;

-- 3. Tabla oficial de periodos académicos + siembra en hora Colombia (America/Bogota)
CREATE TABLE IF NOT EXISTS periodos (
    codigo VARCHAR(7) PRIMARY KEY CHECK (codigo ~ '^[0-9]{4}-[AB]$'),
    estado VARCHAR(10) NOT NULL DEFAULT 'abierto' CHECK (estado IN ('abierto', 'cerrado')),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cerrado_en TIMESTAMPTZ
);

DO $$
DECLARE v_actual VARCHAR(7);
BEGIN
    v_actual := TO_CHAR(NOW() AT TIME ZONE 'America/Bogota', 'YYYY') ||
        CASE WHEN EXTRACT(MONTH FROM NOW() AT TIME ZONE 'America/Bogota') <= 6 THEN '-A' ELSE '-B' END;

    -- Periodos existentes en matriculas: actual y futuros quedan 'abierto'; anteriores quedan 'cerrado'
    INSERT INTO periodos (codigo, estado, cerrado_en)
    SELECT DISTINCT m.periodo,
           CASE WHEN m.periodo >= v_actual THEN 'abierto' ELSE 'cerrado' END,
           CASE WHEN m.periodo < v_actual THEN NOW() ELSE NULL END
    FROM matriculas m
    ON CONFLICT (codigo) DO NOTHING;

    -- Asegurar que el periodo actual exista y quede abierto
    INSERT INTO periodos (codigo, estado, cerrado_en)
    VALUES (v_actual, 'abierto', NULL)
    ON CONFLICT (codigo) DO UPDATE SET estado = 'abierto', cerrado_en = NULL;
END $$;

-- FK de integridad referencial matriculas.periodo -> periodos.codigo (si un periodo viejo incumple CHECK, falla con rollback total)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'matriculas_periodo_fkey') THEN
        ALTER TABLE matriculas
            ADD CONSTRAINT matriculas_periodo_fkey
            FOREIGN KEY (periodo) REFERENCES periodos(codigo) ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
END $$;

-- 4. Bitácora de auditoría de matrículas y periodos
CREATE TABLE IF NOT EXISTS auditoria_matriculas (
    id BIGSERIAL PRIMARY KEY,
    usuario_id INT REFERENCES usuarios(id) ON DELETE SET NULL,
    accion VARCHAR(30) NOT NULL CHECK (accion IN (
        'matriculada', 'reactivada', 'retirada', 'eliminada',
        'cambio_programa', 'periodo_creado', 'periodo_abierto', 'periodo_cerrado'
    )),
    matricula_id INT REFERENCES matriculas(id) ON DELETE SET NULL,
    estudiante_id INT REFERENCES usuarios(id) ON DELETE SET NULL,
    asignatura_id INT REFERENCES asignaturas(id) ON DELETE SET NULL,
    periodo VARCHAR(7),
    motivo VARCHAR(200),
    snapshot JSONB,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS auditoria_matriculas_est_idx ON auditoria_matriculas (estudiante_id, creado_en DESC);
CREATE INDEX IF NOT EXISTS auditoria_matriculas_mat_idx ON auditoria_matriculas (matricula_id);
CREATE INDEX IF NOT EXISTS auditoria_matriculas_per_idx ON auditoria_matriculas (periodo);

-- 5. Seguridad Supabase: RLS activo y API pública (anon/authenticated) revocada;
-- el rol propietario de conexión del backend (postgres) mantiene acceso completo.
ALTER TABLE public.periodos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auditoria_matriculas ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.periodos, public.auditoria_matriculas FROM anon, authenticated;
REVOKE ALL ON SEQUENCE public.auditoria_matriculas_id_seq FROM anon, authenticated;

COMMIT;
