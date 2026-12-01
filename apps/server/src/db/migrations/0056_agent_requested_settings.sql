-- Keep the requested pins separate from the engine's observed session settings.
ALTER TABLE agents ADD COLUMN requested_model text;
ALTER TABLE agents ADD COLUMN requested_effort text;
