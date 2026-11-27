BEGIN;

-- Express connects to Postgres. Keep app outside Supabase's exposed schemas.
CREATE SCHEMA app;

CREATE TABLE app.users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    username text NOT NULL UNIQUE CHECK (username ~ '[^[:space:]]'),
    password_hash text NOT NULL CHECK (password_hash <> ''),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE app.user_roles (
    user_id uuid NOT NULL REFERENCES app.users (id),
    role text NOT NULL CHECK (role IN ('CREATOR', 'APPROVER')),
    PRIMARY KEY (user_id, role)
);

CREATE TABLE app.purchase_orders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_by uuid NOT NULL REFERENCES app.users (id),
    status text NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN ('DRAFT', 'SUBMITTED', 'REJECTED', 'APPROVED')),
    po_number text,
    po_date date,
    vendor_name text,
    document_total_paise bigint,
    pdf_object_key text,
    extraction_method text NOT NULL DEFAULT 'manual'
        CHECK (extraction_method IN ('manual', 'text_layer')),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,

    -- A plain UNIQUE constraint allows multiple NULLs in PostgreSQL.
    CONSTRAINT purchase_orders_po_number_key UNIQUE (po_number),
    CONSTRAINT purchase_orders_po_number_required CHECK (
        status = 'DRAFT' OR po_number IS NOT NULL
    ),
    -- The API trims and uppercases the number before saving it.
    CONSTRAINT purchase_orders_po_number_format CHECK (
        po_number IS NULL OR (
            po_number <> ''
            AND po_number = upper(po_number)
            AND po_number !~ '^[[:space:]]|[[:space:]]$|[[:cntrl:]]'
        )
    ),
    CONSTRAINT purchase_orders_submission_fields CHECK (
        status IN ('DRAFT', 'REJECTED') OR (
            po_date IS NOT NULL
            AND vendor_name IS NOT NULL
            AND vendor_name ~ '[^[:space:]]'
            AND document_total_paise IS NOT NULL
        )
    )
);

-- Express checks item completeness, positive quantities and unit prices, and
-- totals at submission so creators can save incomplete or incorrect drafts.
CREATE TABLE app.po_items (
    po_id uuid NOT NULL REFERENCES app.purchase_orders (id),
    line_number integer NOT NULL CHECK (line_number > 0),
    sku text,
    description text,
    quantity numeric(14, 3) CHECK (quantity <> 'NaN'::numeric),
    unit_price_paise bigint,
    line_total_paise bigint,
    PRIMARY KEY (po_id, line_number)
);

CREATE TABLE app.po_actions (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    po_id uuid NOT NULL REFERENCES app.purchase_orders (id),
    actor_id uuid NOT NULL REFERENCES app.users (id),
    action text NOT NULL CHECK (action IN ('SUBMIT', 'REJECT', 'RESUBMIT', 'APPROVE')),
    acted_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    remark text,
    CONSTRAINT po_actions_reject_reason CHECK (
        action <> 'REJECT' OR (remark IS NOT NULL AND remark ~ '[^[:space:]]')
    )
);

CREATE INDEX purchase_orders_creator_list_idx
    ON app.purchase_orders (created_by, created_at DESC, id);

CREATE INDEX purchase_orders_submitted_queue_idx
    ON app.purchase_orders (created_at, id)
    WHERE status = 'SUBMITTED';

CREATE INDEX po_actions_history_idx
    ON app.po_actions (po_id, id);

COMMIT;
