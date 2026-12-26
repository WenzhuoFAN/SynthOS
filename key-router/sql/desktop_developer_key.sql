CREATE OR REPLACE FUNCTION public.synthos_developer_key_for_web(p_webui_id uuid, p_email text)
RETURNS TABLE (user_id bigint, api_key text, enabled boolean, rpm_limit int,
    concurrency int, balance_usd double precision, user_status text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH membership AS (
        SELECT u.id AS user_id, u.balance, u.status
        FROM public.users u
        LEFT JOIN public.synthos_memberships m ON m.webui_id = p_webui_id
        WHERE lower(u.email) = p_email AND u.status = 'active' AND u.deleted_at IS NULL
            AND u.id = (SELECT min(id) FROM public.users
                WHERE lower(email) = p_email AND status = 'active' AND deleted_at IS NULL
                HAVING count(*) = 1)
            AND ((m.email = p_email AND m.user_id = u.id) OR (m.webui_id IS NULL AND EXISTS (
                SELECT 1 FROM public.synthos_requests r
                WHERE r.webui_id = p_webui_id AND r.email = p_email AND r.kind = 'registration'
                    AND r.state = 'completed' AND r.receipt->>'user_id' = u.id::text)))
    )
    SELECT m.user_id,
        CASE WHEN (dev.status->>'enabled')::boolean THEN k.key::text END,
        coalesce((dev.status->>'enabled')::boolean, false),
        (dev.status->>'rpm_limit')::int, (dev.status->>'concurrency')::int,
        m.balance::double precision, m.status::text
    FROM membership m
    CROSS JOIN LATERAL (SELECT public.synthos_developer_api_status(m.user_id) AS status) dev
    LEFT JOIN public.synthos_developer_api_grants grant_row ON grant_row.user_id = m.user_id
    LEFT JOIN public.api_keys k ON k.id = grant_row.api_key_id AND k.user_id = m.user_id
        AND k.group_id = (dev.status->>'group_id')::bigint
        AND k.status = 'active' AND k.deleted_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at > now());
$$;

REVOKE ALL ON FUNCTION public.synthos_developer_key_for_web(uuid, text) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'webui_key_router') THEN
        GRANT EXECUTE ON FUNCTION public.synthos_developer_key_for_web(uuid, text) TO webui_key_router;
    END IF;
END $$;
