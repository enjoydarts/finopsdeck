-- Keep month and scoped month navigation on active receipts with the same keyset ordering.
CREATE INDEX aws_focus_export_months ON aws_focus_batches(billing_month DESC,created_at DESC,id DESC,export_arn,execution_id,row_count)
  WHERE undone_at IS NULL;
CREATE INDEX aws_focus_export_scope_months ON aws_focus_batches(export_arn,billing_month DESC,created_at DESC,id DESC,execution_id,row_count)
  WHERE undone_at IS NULL;
