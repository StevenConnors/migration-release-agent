-- Contract: remove the legacy amount. Release must refuse this.
ALTER TABLE invoices DROP COLUMN amount_dollars;
