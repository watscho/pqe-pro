import type { Entity } from "../../execution/domain/query-model.ts";
import type { PublicSnapshot } from "../../protocol/progressive.ts";

interface ResultsTableProps<B extends Entity> {
  readonly snapshot: PublicSnapshot<B>;
  readonly groups: readonly string[];
}

function groupCell(snapshot: PublicSnapshot, group: string, id: string): string {
  const patch = snapshot.patches.find((entry) => entry.group === group);
  const row = patch?.items.find((entry) => entry.id === id);
  const pendingResolution = snapshot.completion?.pendingResolution.find(
    (entry) => entry.group === group,
  );
  const result = row?.result ?? pendingResolution?.result;

  if (!result && snapshot.interruption?.pendingGroups.includes(group)) {
    return snapshot.interruption.code;
  }

  if (!result) {
    return snapshot.completion ? "Not requested" : "Loading…";
  }

  if (result.status === "ready") {
    return JSON.stringify(result.value);
  }

  if (result.status === "unavailable") {
    return `Unavailable: ${result.reason}`;
  }

  if (result.status === "error") {
    return result.code;
  }

  return `Skipped: ${result.reason}`;
}

export function ResultsTable<B extends Entity>({ snapshot, groups }: ResultsTableProps<B>) {
  const items = snapshot.initial?.page.items ?? [];

  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Required root</th>
            {groups.map((group) => (
              <th key={group}>{group}</th>
            ))}
          </tr>
        </thead>
        <tbody id="rows">
          {items.map((item) => (
            <tr
              key={item.id}
              data-entity-id={item.id}
            >
              <td>
                <strong>{JSON.stringify(item)}</strong>
                <small>{item.id}</small>
              </td>
              {groups.map((group) => (
                <td
                  key={group}
                  data-group={group}
                >
                  {groupCell(snapshot, group, item.id)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
