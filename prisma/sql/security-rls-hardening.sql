-- ==============================================================================
-- KOMY — HARDENING COMPLETO DE RLS, PERMISOS POSTGREST Y STORAGE (SUPABASE)
-- ==============================================================================
-- Objetivo:
--   1. Cerrar cualquier fuga de base de datos vía PostgREST (anon / authenticated).
--   2. Mantener 100% operativa la conexión de Prisma (rol postgres, dueño de tablas).
--   3. Proteger `public.orders` contra manipulación de montos/items/clientes.
--   4. Eliminar exposición de `Table.qrToken` vía WAL/Realtime a `anon`.
--   5. Endurecer los 4 buckets de Storage (`products`, `logos`, `advanced-customization`, `models-3d`)
--      impidiendo borrado/sobrescritura cross-tenant (`owner = auth.uid()` / `owns_store()`).
--
-- Seguro de ejecutar múltiples veces (idempotente).
-- Ejecutar en: Supabase Dashboard -> SQL Editor -> Run
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. BLOQUEAR ACCESO POSTGREST (anon / authenticated) A TODAS LAS TABLAS DE PRISMA
-- ------------------------------------------------------------------------------
-- Prisma accede por conexión directa (rol `postgres`), que omite RLS automáticamente.
-- Ninguna de estas tablas necesita acceso directo desde el navegador vía PostgREST.
-- Activar RLS sin políticas + revocar GRANTs garantiza 0 fugas incluso con la ANON_KEY pública.

DO $$
DECLARE
    tbl TEXT;
    prisma_tables TEXT[] := ARRAY[
        'Store',
        'Category',
        'Product',
        'ModifierGroup',
        'ModifierOption',
        'OrderIntentLog',
        'DeliveryZone',
        'CustomizationLayout',
        'CustomizationTemplate',
        'CustomizationImage',
        'Waiter',
        'WaiterSession',
        'Plan',
        'SubscriptionPayment',
        '_prisma_migrations'
    ];
BEGIN
    FOREACH tbl IN ARRAY prisma_tables LOOP
        IF EXISTS (
            SELECT 1
            FROM information_schema.tables
            WHERE table_schema = 'public'
              AND table_name = tbl
        ) THEN
            EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
            EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated;', tbl);
            EXECUTE format('GRANT ALL ON TABLE public.%I TO postgres, service_role;', tbl);
        END IF;
    END LOOP;
END $$;

-- Evitar que futuras migraciones de Prisma expongan tablas nuevas a PostgREST por defecto
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;


-- ------------------------------------------------------------------------------
-- 2. ENDURECER TABLA "Table" (PREVENIR FUGA DE qrToken Y ENUMERACIÓN CROSS-TENANT)
-- ------------------------------------------------------------------------------
-- Nota: PostgreSQL logical replication (`REPLICA IDENTITY FULL` + `supabase_realtime`)
-- emite la fila completa en eventos WAL. Si `anon` tiene SELECT en "Table" y la tabla está
-- en `supabase_realtime`, `qrToken` y `waiterId` pueden exponerse vía Realtime WebSocket.
-- Solución:
--   - Revocar acceso directo de `anon` y `authenticated` a `"Table"`.
--   - Remover `"Table"` de `supabase_realtime`.
--   - Emitir un Broadcast minimalista por tienda (`tables-<storeId>`) SIN `qrToken`.

ALTER TABLE public."Table" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Mesas activas visibles" ON public."Table";
REVOKE ALL ON TABLE public."Table" FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public."Table" TO postgres, service_role;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime'
          AND schemaname = 'public'
          AND tablename = 'Table'
    ) THEN
        ALTER PUBLICATION supabase_realtime DROP TABLE public."Table";
    END IF;
END $$;

-- Trigger de Broadcast seguro para disponibilidad de mesas (payload mínimo: nunca envía qrToken)
CREATE OR REPLACE FUNCTION public.broadcast_table_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    target_store_id TEXT;
BEGIN
    target_store_id := COALESCE(NEW."storeId", OLD."storeId");
    IF target_store_id IS NULL THEN
        RETURN COALESCE(NEW, OLD);
    END IF;

    PERFORM realtime.send(
        payload => jsonb_build_object(
            'op', TG_OP,
            'storeId', target_store_id
        ),
        event => 'table-change',
        topic => 'tables-' || target_store_id,
        private => false
    );

    RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION public.broadcast_table_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_broadcast_table_change ON public."Table";
CREATE TRIGGER trg_broadcast_table_change
AFTER INSERT OR UPDATE OF "waiterId", "isActive", "number" OR DELETE ON public."Table"
FOR EACH ROW
EXECUTE FUNCTION public.broadcast_table_change();


-- ------------------------------------------------------------------------------
-- 3. ENDURECER TABLA `public.orders` (AISLAMIENTO POR RESTAURANTE Y PLAN)
-- ------------------------------------------------------------------------------
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

-- Revocar todos los permisos amplios y otorgar solo los estrictamente necesarios
REVOKE ALL ON TABLE public.orders FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.orders TO postgres, service_role;

-- El panel de cocina autenticado solo puede LEER sus propios pedidos y ACTUALIZAR
-- únicamente la columna `status` (nunca `total`, `items`, `customer_name`, `customer_cedula`,
-- `restaurant_id`, `delivered_at` ni `waiter_id`).
GRANT SELECT ON TABLE public.orders TO authenticated;
GRANT UPDATE (status) ON TABLE public.orders TO authenticated;

-- Función auxiliar para validar que el restaurante autenticado tiene suscripción activa/habilitada
CREATE OR REPLACE FUNCTION public.can_access_live_orders(target_restaurant_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public."Store" s
        LEFT JOIN public."Plan" p ON p.id = s."planId"
        WHERE s."userId" = target_restaurant_id::text
          AND s."isActive" = true
          AND s."subscriptionStatus" IN ('TRIAL', 'ACTIVE', 'GRACE_PERIOD')
          AND COALESCE(p.code, 'PRO') = 'PRO'
          AND (
              (s."subscriptionStatus" = 'TRIAL' AND s."trialEndsAt" IS NOT NULL AND s."trialEndsAt" > now())
              OR (s."subscriptionStatus" = 'ACTIVE' AND s."currentPeriodEnd" IS NOT NULL AND s."currentPeriodEnd" > now())
              OR (s."subscriptionStatus" = 'GRACE_PERIOD' AND s."gracePeriodEndsAt" IS NOT NULL AND s."gracePeriodEndsAt" > now())
          )
    );
$$;

REVOKE ALL ON FUNCTION public.can_access_live_orders(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_access_live_orders(uuid) TO authenticated;

DROP POLICY IF EXISTS "Permitir insercion de pedidos para clientes" ON public.orders;
DROP POLICY IF EXISTS "Restaurante puede ver sus propios pedidos" ON public.orders;
DROP POLICY IF EXISTS "Restaurante puede actualizar sus propios pedidos" ON public.orders;

-- SELECT: solo dueño autenticado con suscripción vigente
CREATE POLICY "Restaurante puede ver sus propios pedidos"
ON public.orders
FOR SELECT
TO authenticated
USING (
    auth.uid() = restaurant_id
    AND public.can_access_live_orders(restaurant_id)
);

-- UPDATE: solo dueño autenticado con suscripción vigente (limitado a columna `status` por GRANT)
CREATE POLICY "Restaurante puede actualizar sus propios pedidos"
ON public.orders
FOR UPDATE
TO authenticated
USING (
    auth.uid() = restaurant_id
    AND public.can_access_live_orders(restaurant_id)
)
WITH CHECK (
    auth.uid() = restaurant_id
    AND public.can_access_live_orders(restaurant_id)
    AND status IN ('pending', 'cooking', 'completed', 'cancelled')
);

-- Endurecer permisos de ejecución en funciones trigger SECURITY DEFINER
REVOKE ALL ON FUNCTION public.broadcast_waiter_order() FROM PUBLIC, anon, authenticated;


-- ------------------------------------------------------------------------------
-- 4. FUNCIÓN `public.owns_store` Y POLÍTICAS RLS DE STORAGE (4 BUCKETS)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.owns_store(store_id text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public."Store" s
        WHERE s.id = store_id
          AND s."userId" = auth.uid()::text
    );
$$;

REVOKE ALL ON FUNCTION public.owns_store(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.owns_store(text) TO authenticated;

-- Asegurar configuración segura de los 4 buckets (MIME estrictos y límites de tamaño)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
    ('products', 'products', true, 5242880, ARRAY['image/jpeg', 'image/png', 'image/webp']),
    ('logos', 'logos', true, 5242880, ARRAY['image/jpeg', 'image/png', 'image/webp']),
    ('advanced-customization', 'advanced-customization', true, 5242880, ARRAY['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
    ('models-3d', 'models-3d', true, 104857600, ARRAY['model/gltf-binary', 'image/png', 'image/jpeg', 'image/webp'])
ON CONFLICT (id) DO UPDATE
SET public = EXCLUDED.public,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Bucket: products (solo el dueño del archivo `owner = auth.uid()` puede modificar/borrar)
DROP POLICY IF EXISTS "products public read" ON storage.objects;
DROP POLICY IF EXISTS "products auth insert" ON storage.objects;
DROP POLICY IF EXISTS "products auth update" ON storage.objects;
DROP POLICY IF EXISTS "products auth delete" ON storage.objects;

CREATE POLICY "products public read"
ON storage.objects FOR SELECT
TO public
USING (bucket_id = 'products');

CREATE POLICY "products auth insert"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'products'
    AND owner = auth.uid()
);

CREATE POLICY "products auth update"
ON storage.objects FOR UPDATE
TO authenticated
USING (bucket_id = 'products' AND owner = auth.uid())
WITH CHECK (bucket_id = 'products' AND owner = auth.uid());

CREATE POLICY "products auth delete"
ON storage.objects FOR DELETE
TO authenticated
USING (bucket_id = 'products' AND owner = auth.uid());

-- Bucket: logos (solo el dueño del archivo `owner = auth.uid()` puede modificar/borrar)
DROP POLICY IF EXISTS "logos public read" ON storage.objects;
DROP POLICY IF EXISTS "logos auth insert" ON storage.objects;
DROP POLICY IF EXISTS "logos auth update" ON storage.objects;
DROP POLICY IF EXISTS "logos auth delete" ON storage.objects;

CREATE POLICY "logos public read"
ON storage.objects FOR SELECT
TO public
USING (bucket_id = 'logos');

CREATE POLICY "logos auth insert"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'logos'
    AND owner = auth.uid()
);

CREATE POLICY "logos auth update"
ON storage.objects FOR UPDATE
TO authenticated
USING (bucket_id = 'logos' AND owner = auth.uid())
WITH CHECK (bucket_id = 'logos' AND owner = auth.uid());

CREATE POLICY "logos auth delete"
ON storage.objects FOR DELETE
TO authenticated
USING (bucket_id = 'logos' AND owner = auth.uid());

-- Bucket: advanced-customization (scoped por carpeta `{storeId}/...` con `owns_store`)
DROP POLICY IF EXISTS "advanced-customization upload" ON storage.objects;
DROP POLICY IF EXISTS "advanced-customization update" ON storage.objects;
DROP POLICY IF EXISTS "advanced-customization delete" ON storage.objects;
DROP POLICY IF EXISTS "advanced-customization select" ON storage.objects;

CREATE POLICY "advanced-customization select"
ON storage.objects FOR SELECT
TO public
USING (bucket_id = 'advanced-customization');

CREATE POLICY "advanced-customization upload"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'advanced-customization'
    AND public.owns_store((storage.foldername(name))[1])
);

CREATE POLICY "advanced-customization update"
ON storage.objects FOR UPDATE
TO authenticated
USING (
    bucket_id = 'advanced-customization'
    AND public.owns_store((storage.foldername(name))[1])
)
WITH CHECK (
    bucket_id = 'advanced-customization'
    AND public.owns_store((storage.foldername(name))[1])
);

CREATE POLICY "advanced-customization delete"
ON storage.objects FOR DELETE
TO authenticated
USING (
    bucket_id = 'advanced-customization'
    AND public.owns_store((storage.foldername(name))[1])
);

-- Bucket: models-3d (scoped por carpeta `{storeId}/{productId}/...` con `owns_store`)
DROP POLICY IF EXISTS "models-3d upload" ON storage.objects;
DROP POLICY IF EXISTS "models-3d update" ON storage.objects;
DROP POLICY IF EXISTS "models-3d delete" ON storage.objects;
DROP POLICY IF EXISTS "models-3d select" ON storage.objects;

CREATE POLICY "models-3d select"
ON storage.objects FOR SELECT
TO public
USING (bucket_id = 'models-3d');

CREATE POLICY "models-3d upload"
ON storage.objects FOR INSERT
TO authenticated
WITH CHECK (
    bucket_id = 'models-3d'
    AND public.owns_store((storage.foldername(name))[1])
);

CREATE POLICY "models-3d update"
ON storage.objects FOR UPDATE
TO authenticated
USING (
    bucket_id = 'models-3d'
    AND public.owns_store((storage.foldername(name))[1])
)
WITH CHECK (
    bucket_id = 'models-3d'
    AND public.owns_store((storage.foldername(name))[1])
);

CREATE POLICY "models-3d delete"
ON storage.objects FOR DELETE
TO authenticated
USING (
    bucket_id = 'models-3d'
    AND public.owns_store((storage.foldername(name))[1])
);


-- ------------------------------------------------------------------------------
-- 5. CONSULTA DE VERIFICACIÓN POST-EJECUCIÓN
-- ------------------------------------------------------------------------------
-- Verifica que TODAS las tablas en `public` tengan `rowsecurity = true`:
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;
