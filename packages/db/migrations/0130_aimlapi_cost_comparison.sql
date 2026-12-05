ALTER TABLE aimlapi_model_cost_days ADD COLUMN model_charges TEXT CHECK (model_charges IS NULL OR (
  length(CAST(model_charges AS BLOB)) <= 16384 AND json_valid(model_charges) AND json_type(model_charges) = 'array'
));

CREATE INDEX aimlapi_project_duplicate_source ON cost_records(source_record_key,connection_id)
  WHERE metric_id='aimlapi.daily_reported_model_cost' AND mapping_version='aimlapi/2';
