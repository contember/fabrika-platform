-- The stage history of every deal. A trigger writes it, so it holds for every writer of `deals`, a raw statement
-- included: database code, which this migration declares and the approver reviews.
CREATE TABLE deal_stage_changes (
	id UUID PRIMARY KEY,
	deal_id UUID NOT NULL,
	company_id UUID NOT NULL,
	org_id TEXT NOT NULL,
	from_stage deal_stage NOT NULL,
	to_stage deal_stage NOT NULL,
	changed_at TIMESTAMPTZ NOT NULL,
	FOREIGN KEY (deal_id, company_id, org_id) REFERENCES deals (id, company_id, org_id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX deal_stage_changes_deal ON deal_stage_changes (deal_id);

CREATE FUNCTION deals_record_stage_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	INSERT INTO deal_stage_changes (id, deal_id, company_id, org_id, from_stage, to_stage, changed_at)
	VALUES (gen_random_uuid(), NEW.id, NEW.company_id, NEW.org_id, OLD.stage, NEW.stage, now());
	RETURN NEW;
END
$$;

CREATE TRIGGER deals_record_stage_change AFTER UPDATE OF stage ON deals
	FOR EACH ROW WHEN (OLD.stage IS DISTINCT FROM NEW.stage) EXECUTE FUNCTION deals_record_stage_change();
