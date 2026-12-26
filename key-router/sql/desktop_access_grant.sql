CREATE OR REPLACE FUNCTION public.synthos_desktop_grant_for_web(p_webui_id uuid, p_email text)
RETURNS TABLE (
    user_id bigint,
    api_key text,
    paygo_key text,
    enabled boolean,
    route_kind text,
    plan text,
    rpm_limit int,
    concurrency int,
    balance_usd double precision,
    subscription_remaining_usd double precision,
    user_status text,
    native_subscription_id bigint,
    deny_reason text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    WITH membership AS (
        SELECT p_webui_id AS webui_id, p_email AS email, u.id AS user_id,
            u.balance, u.status, u.concurrency AS user_concurrency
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
    ), trial AS (
        SELECT m.user_id,
            EXISTS (SELECT 1 FROM public.synthos_trial_only t WHERE t.user_id = m.user_id) AS is_trial_only
        FROM membership m
    ), web AS (
        SELECT w.subscription_key, w.paygo_key, w.native_subscription_id
        FROM public.synthos_web_billing_keys(p_webui_id, p_email) w
    ), sub_info AS (
        SELECT
            lower(g.name)::text AS plan_name,
            CASE
                WHEN g.name = 'Ultra' THEN CASE WHEN g.rpm_limit BETWEEN 1 AND 4 THEN g.rpm_limit ELSE 4 END
                WHEN g.rpm_limit BETWEEN 1 AND 20 THEN g.rpm_limit
                ELSE 20
            END AS sub_rpm,
            CASE
                WHEN g.name = 'Ultra' OR m.user_concurrency = 1 THEN 1
                ELSE 2
            END AS sub_concurrency,
            (
                SELECT min(rem)::double precision
                FROM (VALUES
                    (CASE WHEN g.daily_limit_usd IS NOT NULL AND g.daily_limit_usd > 0 THEN
                        greatest(0::numeric, g.daily_limit_usd - CASE
                            WHEN s.daily_window_start IS NOT NULL AND statement_timestamp() - s.daily_window_start < interval '24 hours'
                            THEN s.daily_usage_usd ELSE 0::numeric END) END),
                    (CASE WHEN g.weekly_limit_usd IS NOT NULL AND g.weekly_limit_usd > 0 THEN
                        greatest(0::numeric, g.weekly_limit_usd - CASE
                            WHEN s.weekly_window_start IS NOT NULL AND statement_timestamp() - s.weekly_window_start < interval '7 days'
                            THEN s.weekly_usage_usd ELSE 0::numeric END) END),
                    (CASE WHEN g.monthly_limit_usd IS NOT NULL AND g.monthly_limit_usd > 0 THEN
                        greatest(0::numeric, g.monthly_limit_usd - CASE
                            WHEN s.monthly_window_start IS NOT NULL AND statement_timestamp() - s.monthly_window_start < interval '30 days'
                            THEN s.monthly_usage_usd ELSE 0::numeric END) END)
                ) AS w(rem)
                WHERE rem IS NOT NULL
            ) AS remaining_usd
        FROM membership m
        JOIN web ON web.subscription_key IS NOT NULL
        JOIN public.api_keys k ON k.key = web.subscription_key AND k.user_id = m.user_id AND k.deleted_at IS NULL
        JOIN public.groups g ON g.id = k.group_id AND g.status = 'active' AND g.deleted_at IS NULL
        JOIN public.user_subscriptions s ON s.user_id = m.user_id AND s.group_id = g.id
            AND s.status = 'active' AND s.deleted_at IS NULL
            AND s.starts_at <= statement_timestamp() AND s.expires_at > statement_timestamp()
        LIMIT 1
    ), dev_info AS (
        SELECT
            coalesce((dev.status->>'enabled')::boolean, false) AND dk.key IS NOT NULL AS dev_enabled,
            dk.key::text AS dev_key,
            CASE WHEN (dev.status->>'rpm_limit')::int BETWEEN 1 AND 20 THEN (dev.status->>'rpm_limit')::int ELSE 20 END AS dev_rpm,
            CASE WHEN (dev.status->>'concurrency')::int = 1 THEN 1 ELSE 2 END AS dev_concurrency
        FROM membership m
        CROSS JOIN LATERAL (SELECT public.synthos_developer_api_status(m.user_id) AS status) dev
        LEFT JOIN public.synthos_developer_api_grants grant_row ON grant_row.user_id = m.user_id
        LEFT JOIN public.api_keys dk ON dk.id = grant_row.api_key_id AND dk.user_id = m.user_id
            AND dk.group_id = (dev.status->>'group_id')::bigint
            AND dk.status = 'active' AND dk.deleted_at IS NULL
            AND (dk.expires_at IS NULL OR dk.expires_at > statement_timestamp())
    ), paygo_info AS (
        SELECT
            CASE WHEN pg.rpm_limit BETWEEN 1 AND 20 THEN pg.rpm_limit ELSE 20 END AS paygo_rpm,
            CASE WHEN m.user_concurrency = 1 THEN 1 ELSE 2 END AS paygo_concurrency
        FROM membership m
        JOIN web ON web.paygo_key IS NOT NULL
        JOIN public.api_keys pk ON pk.key = web.paygo_key AND pk.user_id = m.user_id AND pk.deleted_at IS NULL
        JOIN public.groups pg ON pg.id = pk.group_id AND pg.status = 'active' AND pg.deleted_at IS NULL
        LIMIT 1
    )
    SELECT
        m.user_id,
        CASE
            WHEN t.is_trial_only THEN NULL::text
            WHEN web.subscription_key IS NOT NULL AND si.plan_name IS NOT NULL THEN web.subscription_key
            WHEN coalesce(di.dev_enabled, false) THEN di.dev_key
            WHEN web.paygo_key IS NOT NULL AND pi.paygo_rpm IS NOT NULL THEN web.paygo_key
            ELSE NULL::text
        END AS api_key,
        CASE
            WHEN t.is_trial_only THEN NULL::text
            WHEN web.subscription_key IS NOT NULL AND si.plan_name IS NOT NULL AND m.balance > 0 THEN web.paygo_key
            ELSE NULL::text
        END AS paygo_key,
        CASE
            WHEN t.is_trial_only THEN false
            WHEN web.subscription_key IS NOT NULL AND si.plan_name IS NOT NULL THEN true
            WHEN coalesce(di.dev_enabled, false) THEN true
            WHEN web.paygo_key IS NOT NULL AND pi.paygo_rpm IS NOT NULL THEN true
            ELSE false
        END AS enabled,
        CASE
            WHEN t.is_trial_only THEN NULL::text
            WHEN web.subscription_key IS NOT NULL AND si.plan_name IS NOT NULL THEN 'subscription'::text
            WHEN coalesce(di.dev_enabled, false) THEN 'developer'::text
            WHEN web.paygo_key IS NOT NULL AND pi.paygo_rpm IS NOT NULL THEN 'paygo'::text
            ELSE NULL::text
        END AS route_kind,
        CASE
            WHEN t.is_trial_only THEN NULL::text
            WHEN web.subscription_key IS NOT NULL AND si.plan_name IS NOT NULL THEN si.plan_name
            WHEN coalesce(di.dev_enabled, false) THEN 'developer'::text
            WHEN web.paygo_key IS NOT NULL AND pi.paygo_rpm IS NOT NULL THEN 'paygo'::text
            ELSE NULL::text
        END AS plan,
        CASE
            WHEN t.is_trial_only THEN NULL::int
            WHEN web.subscription_key IS NOT NULL AND si.plan_name IS NOT NULL THEN si.sub_rpm
            WHEN coalesce(di.dev_enabled, false) THEN di.dev_rpm
            WHEN web.paygo_key IS NOT NULL AND pi.paygo_rpm IS NOT NULL THEN pi.paygo_rpm
            ELSE NULL::int
        END AS rpm_limit,
        CASE
            WHEN t.is_trial_only THEN NULL::int
            WHEN web.subscription_key IS NOT NULL AND si.plan_name IS NOT NULL THEN si.sub_concurrency
            WHEN coalesce(di.dev_enabled, false) THEN di.dev_concurrency
            WHEN web.paygo_key IS NOT NULL AND pi.paygo_rpm IS NOT NULL THEN pi.paygo_concurrency
            ELSE NULL::int
        END AS concurrency,
        m.balance::double precision AS balance_usd,
        CASE
            WHEN NOT t.is_trial_only AND web.subscription_key IS NOT NULL AND si.plan_name IS NOT NULL
            THEN si.remaining_usd
            ELSE NULL::double precision
        END AS subscription_remaining_usd,
        m.status::text AS user_status,
        CASE WHEN NOT t.is_trial_only THEN web.native_subscription_id ELSE NULL::bigint END AS native_subscription_id,
        CASE
            WHEN t.is_trial_only THEN 'trial_only'::text
            WHEN (web.subscription_key IS NOT NULL AND si.plan_name IS NOT NULL)
                OR coalesce(di.dev_enabled, false)
                OR (web.paygo_key IS NOT NULL AND pi.paygo_rpm IS NOT NULL)
            THEN NULL::text
            ELSE 'plan_required'::text
        END AS deny_reason
    FROM membership m
    JOIN trial t ON t.user_id = m.user_id
    LEFT JOIN web ON true
    LEFT JOIN sub_info si ON true
    LEFT JOIN dev_info di ON true
    LEFT JOIN paygo_info pi ON true;
$$;

REVOKE ALL ON FUNCTION public.synthos_desktop_grant_for_web(uuid, text) FROM PUBLIC;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'webui_key_router') THEN
        GRANT EXECUTE ON FUNCTION public.synthos_desktop_grant_for_web(uuid, text) TO webui_key_router;
    END IF;
END $$;
