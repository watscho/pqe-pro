ALTER TABLE pqe_control.generations ADD COLUMN operation_count integer NOT NULL DEFAULT 0 CHECK(operation_count BETWEEN 0 AND 1000000);
UPDATE pqe_control.generations g SET operation_count=(SELECT count(*) FROM pqe_control.operations o WHERE o.generation=g.id);
ALTER TABLE pqe_control.budgets ADD COLUMN generation_units integer NOT NULL DEFAULT 13 CHECK(generation_units>0);
CREATE TABLE pqe_control.resources(generation uuid NOT NULL REFERENCES pqe_control.generations,resource_hash text NOT NULL CHECK(length(resource_hash)=64),identity jsonb NOT NULL,PRIMARY KEY(generation,resource_hash));
GRANT SELECT,INSERT ON pqe_control.resources TO pqe_control_writer;
