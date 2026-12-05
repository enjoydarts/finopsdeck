-- A manually recorded invoice proves the billed fee. Only a ledger match can suppress the renewal reminder.
DROP TRIGGER cancel_linked_contract_reminders;
CREATE TRIGGER cancel_linked_contract_reminders AFTER INSERT ON contract_charge_links
WHEN NEW.unlinked_at IS NULL
  AND COALESCE(json_extract(NEW.snapshot,'$.sourceType'),'') <> 'manual_invoice'
BEGIN
  DELETE FROM notification_outbox WHERE state = 'pending' AND contract_reminder_id = (
    SELECT id FROM contract_renewal_reminders WHERE contract_id = NEW.contract_id AND renewal_on = NEW.renewal_on
  );
END;
