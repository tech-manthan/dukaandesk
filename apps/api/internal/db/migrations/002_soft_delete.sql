alter table pipelines add column deleted_at timestamptz;
alter table branches add column deleted_at timestamptz;
alter table message_templates add column deleted_at timestamptz;
alter table khata_entries add column updated_at timestamptz;
alter table products add column updated_at timestamptz;
alter table tasks add column updated_at timestamptz;
alter table visits add column updated_at timestamptz;
alter table calls add column updated_at timestamptz;
