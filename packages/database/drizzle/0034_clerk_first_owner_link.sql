GRANT SELECT (external_identity_id, organization_id)
	ON app.first_owner_registrations TO lead_agent_membership_definer;
--> statement-breakpoint
CREATE FUNCTION app.link_first_owner_clerk_identity(
	p_organization_id uuid, p_user_id uuid, p_membership_id uuid,
	p_prior_issuer varchar, p_issuer varchar, p_subject varchar,
	p_identity_id uuid, p_audit_id uuid, p_request_id varchar, p_correlation_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
	v_previous_scope text := pg_catalog.current_setting('app.organization_id', true);
	v_existing record;
	v_owner uuid;
	v_now timestamptz := pg_catalog.now();
BEGIN
	IF p_prior_issuer = p_issuer
		OR p_issuer !~ '^https://[a-z0-9-]+\.clerk\.accounts\.dev$'
		OR p_subject !~ '^user_[A-Za-z0-9]{1,128}$'
	THEN
		RETURN false;
	END IF;

	-- Serialize against signup and invitation acceptance for this exact subject.
	PERFORM pg_catalog.pg_advisory_xact_lock(
		pg_catalog.hashtextextended(p_issuer || pg_catalog.chr(31) || p_subject, 66007)
	);
	PERFORM pg_catalog.set_config('app.organization_id', p_organization_id::text, true);
	SELECT membership.id INTO v_owner
		FROM app.first_owner_registrations AS registration
		JOIN public.external_identities AS prior ON prior.id = registration.external_identity_id
		JOIN public.users AS account ON account.id = prior.user_id
		JOIN public.organizations AS organization ON organization.id = registration.organization_id
		JOIN public.memberships AS membership ON membership.organization_id = organization.id
			AND membership.user_id = account.id
		WHERE organization.id = p_organization_id AND organization.status = 'active'
			AND account.id = p_user_id AND account.status = 'active'
			AND prior.issuer = p_prior_issuer AND prior.status = 'active'
			AND membership.id = p_membership_id AND membership.role = 'owner'
			AND membership.status = 'active'
		FOR UPDATE OF membership, account, prior;
	IF v_owner IS NULL THEN
		PERFORM pg_catalog.set_config('app.organization_id', COALESCE(v_previous_scope, ''), true);
		RETURN false;
	END IF;

	SELECT identity.user_id, identity.status INTO v_existing
		FROM public.external_identities AS identity
		WHERE identity.issuer = p_issuer AND identity.subject = p_subject
		FOR UPDATE;
	IF FOUND THEN
		PERFORM pg_catalog.set_config('app.organization_id', COALESCE(v_previous_scope, ''), true);
		RETURN v_existing.user_id = p_user_id AND v_existing.status = 'active';
	END IF;
	IF EXISTS (
		SELECT 1 FROM public.external_identities AS identity
		WHERE identity.user_id = p_user_id AND identity.issuer = p_issuer
	) THEN
		PERFORM pg_catalog.set_config('app.organization_id', COALESCE(v_previous_scope, ''), true);
		RETURN false;
	END IF;

	INSERT INTO public.external_identities (id, user_id, issuer, subject, status, linked_at)
		VALUES (p_identity_id, p_user_id, p_issuer, p_subject, 'active', v_now);
	INSERT INTO public.audit_events (
		id, organization_id, event_type, actor_type, actor_id, actor_membership_id,
		target_type, target_id, action, result, request_id, trace_id, correlation_id, occurred_at
	) VALUES (
		p_audit_id, p_organization_id, 'external_identity.linked', 'member', p_user_id, p_membership_id,
		'external_identity', p_identity_id, 'external_identity.linked', 'succeeded',
		p_request_id, p_request_id, p_correlation_id, v_now
	);

	PERFORM pg_catalog.set_config('app.organization_id', COALESCE(v_previous_scope, ''), true);
	RETURN true;
END
$function$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app.link_first_owner_clerk_identity(
	uuid, uuid, uuid, varchar, varchar, varchar, uuid, uuid, varchar, uuid
) FROM PUBLIC, lead_agent_runtime, lead_agent_ingress;
--> statement-breakpoint
GRANT lead_agent_membership_definer TO CURRENT_USER WITH SET TRUE;
--> statement-breakpoint
GRANT CREATE ON SCHEMA app TO lead_agent_membership_definer;
--> statement-breakpoint
ALTER FUNCTION app.link_first_owner_clerk_identity(
	uuid, uuid, uuid, varchar, varchar, varchar, uuid, uuid, varchar, uuid
) OWNER TO lead_agent_membership_definer;
--> statement-breakpoint
SET ROLE lead_agent_membership_definer;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app.link_first_owner_clerk_identity(
	uuid, uuid, uuid, varchar, varchar, varchar, uuid, uuid, varchar, uuid
) TO lead_agent_auth;
--> statement-breakpoint
RESET ROLE;
--> statement-breakpoint
REVOKE CREATE ON SCHEMA app FROM lead_agent_membership_definer;
--> statement-breakpoint
GRANT lead_agent_membership_definer TO CURRENT_USER WITH SET FALSE;
