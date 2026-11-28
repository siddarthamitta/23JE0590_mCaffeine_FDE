BEGIN;

ALTER TABLE app.purchase_orders
    ADD COLUMN pdf_original_filename text;

COMMIT;
