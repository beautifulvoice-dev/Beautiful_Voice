-- The ops connection must also set app.shop_id in the current transaction.
GRANT SELECT (id, shop_id, trace_id, causation_id, event_type, result_code, recorded_at)
  ON crm.action_logs TO bv_ops;
GRANT INSERT (shop_id, trace_id, event_type, result_code) ON crm.action_logs TO bv_ops;
CREATE POLICY ops_log_query_only ON crm.action_logs AS RESTRICTIVE FOR INSERT TO bv_ops
  WITH CHECK (event_type = 'ops.log_query' AND result_code IN ('found', 'not_found'));
