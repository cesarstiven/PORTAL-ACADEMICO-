# Copias de seguridad de la base de datos

Supabase en plan gratis **no guarda copias**. Por eso GitHub saca una cada día a las 3:00 a. m. (hora de Colombia),
la prueba restaurándola y la guarda **cifrada durante 30 días** (archivo `.github/workflows/backup.yml`).

## Configurar (una sola vez)

1. En Supabase: **Project Settings → Database → Connection string → Session pooler**. Copia esa cadena (puerto **5432**)
   con la contraseña de la base. *No uses la conexión directa: es solo IPv6 y GitHub no la alcanza.*
2. En GitHub: **Settings → Secrets and variables → Actions → New repository secret**:
   - `SUPABASE_DB_URL` = la cadena del paso 1.
   - `BACKUP_PASSPHRASE` = una clave larga (20+ caracteres). **Guárdala también en otro lugar seguro**:
     sin ella los backups no se pueden abrir.
3. Pruébalo: pestaña **Actions → Backup diario de la base → Run workflow**. Debe terminar en verde y mostrar
   "Restauración OK: N usuarios, N notas…".

## Restaurar una copia

1. Descarga el archivo: **Actions → la corrida del día que quieres → Artifacts → backup-cepdeco-…** (es un `.zip`).
2. Descifra (necesitas `gpg` y PostgreSQL 17 instalados):

   ```bash
   gpg --decrypt cepdeco-AAAA-MM-DD.dump.gpg > cepdeco.dump
   ```

3. Restaura **primero en una base de prueba** y revisa los datos. Solo si todo está bien, restaura en la real:

   ```bash
   pg_restore --no-owner --no-privileges --clean --if-exists -d "CADENA_DE_LA_BASE_DESTINO" cepdeco.dump
   ```

   `--clean` borra y vuelve a crear las tablas del esquema `public`: **todo lo que se haya hecho después de la copia se pierde**.
4. Después de restaurar, corre `backend/schema.sql` en el editor SQL de Supabase para volver a cerrar la API pública
   (RLS y permisos), porque la copia no incluye permisos.

## Qué incluye y qué no

- Incluye: todas las tablas del portal (usuarios, notas, matrículas, pagos, certificados, cartera, abonos, aceptaciones legales).
- No incluye: configuración de Supabase, variables de Render ni archivos fuera de la base.
- Las copias tienen datos personales (también de menores): no las descifres en computadores compartidos y bórralas cuando ya no las necesites.
