BEGIN;

ALTER TABLE mianjing_notebook_problems ADD COLUMN leetcode_number INTEGER
  CHECK (leetcode_number > 0);

CREATE TABLE mianjing_notebook_problem_types (
  problem_id UUID NOT NULL REFERENCES mianjing_notebook_problems(id) ON DELETE CASCADE ON UPDATE CASCADE,
  type_id UUID NOT NULL REFERENCES mianjing_notebook_types(id) ON DELETE CASCADE ON UPDATE CASCADE,
  position SMALLINT NOT NULL CHECK (position BETWEEN 1 AND 3),
  PRIMARY KEY (problem_id, type_id),
  UNIQUE (problem_id, position)
);
CREATE INDEX mianjing_notebook_problem_types_type_id_idx ON mianjing_notebook_problem_types(type_id);

INSERT INTO mianjing_notebook_problem_types (problem_id, type_id, position)
SELECT id, type_id, 1 FROM mianjing_notebook_problems WHERE type_id IS NOT NULL;

-- Only infer unambiguous title prefixes and explicit LeetCode markers once.
WITH candidates AS (
  SELECT id, match[1]::numeric AS num
  FROM mianjing_notebook_problems,
    LATERAL regexp_matches(title, '^[[:space:]]*([0-9]+)[.．、](?![0-9])') AS match
  UNION ALL
  SELECT id, match[1]::numeric
  FROM mianjing_notebook_problems,
    LATERAL regexp_matches(title, '(?:力扣|leetcode)[[:space:]]*[#：:]?[[:space:]]*([0-9]+)(?![0-9a-z]|[.．][0-9])', 'gi') AS match
), resolved AS (
  SELECT id, min(num) AS num FROM candidates GROUP BY id
  HAVING min(num) = max(num) AND min(num) BETWEEN 1 AND 2147483647
)
UPDATE mianjing_notebook_problems p SET leetcode_number = r.num::integer
FROM resolved r WHERE p.id = r.id;

COMMIT;
