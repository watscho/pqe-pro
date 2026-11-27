CREATE TABLE pqe_control.provider_generations(id uuid PRIMARY KEY,runtime_id text NOT NULL,container_id text NOT NULL,artifact_hash text NOT NULL,state text NOT NULL CHECK(state IN('active','retired')),created_at timestamptz NOT NULL DEFAULT clock_timestamp());
GRANT SELECT,INSERT,UPDATE ON pqe_control.provider_generations TO pqe_provider_writer;
