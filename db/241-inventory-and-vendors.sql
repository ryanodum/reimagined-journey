CREATE TABLE vendors (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    code text,
    contact_name text,
    email text,
    phone text,
    account_number text,
    payment_terms text,
    notes text,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,name)
);

CREATE TABLE inventory_locations (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    kind text NOT NULL CHECK(kind IN ('warehouse','truck')),
    member_id uuid,
    address text,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,name),
    FOREIGN KEY(tenant_id,member_id) REFERENCES members(tenant_id,id),
    CHECK(kind='truck' OR member_id IS NULL)
);

CREATE TABLE inventory_stock_levels (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    location_id uuid NOT NULL,
    catalog_item_id uuid NOT NULL,
    quantity_on_hand numeric NOT NULL DEFAULT 0 CHECK(quantity_on_hand>=0),
    quantity_allocated numeric NOT NULL DEFAULT 0 CHECK(quantity_allocated BETWEEN 0 AND quantity_on_hand),
    reorder_point numeric NOT NULL DEFAULT 0 CHECK(reorder_point>=0),
    reorder_quantity numeric NOT NULL DEFAULT 0 CHECK(reorder_quantity>=0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    UNIQUE(tenant_id,location_id,catalog_item_id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES inventory_locations(tenant_id,id),
    FOREIGN KEY(tenant_id,catalog_item_id) REFERENCES catalog_items(tenant_id,id)
);

CREATE TABLE inventory_movements (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    location_id uuid NOT NULL,
    counterparty_location_id uuid,
    catalog_item_id uuid NOT NULL,
    kind text NOT NULL CHECK(kind IN ('receive','transfer_out','transfer_in','allocate','release','deduct','adjust')),
    quantity_delta numeric NOT NULL CHECK(quantity_delta<>0),
    unit_cost_minor bigint CHECK(unit_cost_minor>=0),
    job_id uuid,
    visit_id uuid,
    purchase_order_id uuid,
    notes text,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES inventory_locations(tenant_id,id),
    FOREIGN KEY(tenant_id,counterparty_location_id) REFERENCES inventory_locations(tenant_id,id),
    FOREIGN KEY(tenant_id,catalog_item_id) REFERENCES catalog_items(tenant_id,id),
    FOREIGN KEY(tenant_id,job_id) REFERENCES jobs(tenant_id,id),
    FOREIGN KEY(tenant_id,visit_id) REFERENCES visits(tenant_id,id),
    FOREIGN KEY(tenant_id,purchase_order_id) REFERENCES purchase_orders(tenant_id,id),
    FOREIGN KEY(tenant_id,created_by) REFERENCES members(tenant_id,id)
);

CREATE INDEX inventory_job_movements ON inventory_movements(tenant_id,location_id,catalog_item_id,job_id);
CREATE TABLE inventory_alerts (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    location_id uuid NOT NULL,
    catalog_item_id uuid NOT NULL,
    quantity_on_hand numeric NOT NULL,
    reorder_point numeric NOT NULL,
    version bigint NOT NULL DEFAULT 1,
    status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','acknowledged','resolved')),
    created_at timestamptz NOT NULL DEFAULT now(),
    acknowledged_by uuid,
    acknowledged_at timestamptz,
    resolved_at timestamptz,
    PRIMARY KEY(tenant_id,id),
    FOREIGN KEY(tenant_id,location_id) REFERENCES inventory_locations(tenant_id,id),
    FOREIGN KEY(tenant_id,catalog_item_id) REFERENCES catalog_items(tenant_id,id),
    FOREIGN KEY(tenant_id,acknowledged_by) REFERENCES members(tenant_id,id)
);

CREATE UNIQUE INDEX inventory_active_alert ON inventory_alerts(tenant_id,location_id,catalog_item_id) WHERE status IN ('open','acknowledged');
ALTER TABLE purchase_orders ADD COLUMN vendor_id uuid, ADD COLUMN destination_location_id uuid,
    ADD COLUMN notes text, ADD COLUMN expected_on date, ADD COLUMN received_at timestamptz,
    ADD FOREIGN KEY(tenant_id,vendor_id) REFERENCES vendors(tenant_id,id), ADD FOREIGN KEY(tenant_id,destination_location_id) REFERENCES inventory_locations(tenant_id,id);
ALTER TABLE purchase_order_lines ADD COLUMN received_quantity numeric NOT NULL DEFAULT 0 CHECK(received_quantity BETWEEN 0 AND quantity);

ALTER TABLE vendors ENABLE ROW LEVEL SECURITY;
ALTER TABLE vendors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON vendors AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON vendors USING(true) WITH CHECK(true);
ALTER TABLE inventory_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_locations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON inventory_locations AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON inventory_locations USING(true) WITH CHECK(true);
ALTER TABLE inventory_stock_levels ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_stock_levels FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON inventory_stock_levels AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON inventory_stock_levels USING(true) WITH CHECK(true);
ALTER TABLE inventory_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON inventory_movements AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON inventory_movements USING(true) WITH CHECK(true);
ALTER TABLE inventory_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_fence ON inventory_alerts AS RESTRICTIVE USING(tenant_id=fsm.tenant_id()) WITH CHECK(tenant_id=fsm.tenant_id());
CREATE POLICY tenant_access ON inventory_alerts USING(true) WITH CHECK(true);
GRANT SELECT,INSERT,UPDATE,DELETE ON vendors,inventory_locations,inventory_stock_levels,inventory_movements,inventory_alerts TO fsm_app_runtime;
