-- Retain existing encrypted settings until the first write by the panel.
ALTER TABLE affinity_router.integrations
 ADD COLUMN claims text NOT NULL DEFAULT '',
 ADD COLUMN alerts text NOT NULL DEFAULT '';
