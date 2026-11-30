-- Neon reports all child branch-hours in extra_branches_month, including the plan allowance.
UPDATE observations SET unit = 'branch_hours'
WHERE metric_id = 'neon.extra_branches_month' AND unit = 'branch_months';

UPDATE metric_current SET unit = 'branch_hours'
WHERE metric_id = 'neon.extra_branches_month' AND unit = 'branch_months';
