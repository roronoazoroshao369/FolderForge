export interface FleetDeleteFailure { id: string; error: string }
export interface FleetDeleteResponse { ok: boolean; deleted: string[]; failed: FleetDeleteFailure[]; remaining: string[] }
interface FleetInventoryItem { id: string }

const FLEET_ID = /^flt_[a-f0-9]{8}$/;

export function fleetDeleteRetryChoices(
  failures: readonly FleetDeleteFailure[],
  inventory: readonly FleetInventoryItem[],
  stale: boolean,
): string[] {
  if (stale) return [];
  const present = new Set(inventory.map(item => item.id));
  return [...new Set(failures.map(item => item.id))].filter(id => FLEET_ID.test(id) && present.has(id));
}

export async function retryFleetDeletion(
  selection: readonly string[],
  readInventory: () => Promise<readonly FleetInventoryItem[]>,
  deleteOne: (id: string) => Promise<FleetDeleteResponse>,
): Promise<Pick<FleetDeleteResponse, 'deleted' | 'failed'>> {
  const ids = [...selection];
  if (ids.length === 0 || new Set(ids).size !== ids.length || ids.some(id => !FLEET_ID.test(id))) {
    throw new Error('Select the Fleets to retry before confirming.');
  }
  const present = new Set((await readInventory()).map(item => item.id));
  if (ids.some(id => !present.has(id))) {
    throw new Error('Fleet inventory changed. Refresh and confirm again.');
  }

  const deleted: string[] = [];
  const failed: FleetDeleteFailure[] = [];
  // These are separately guarded single-Fleet requests, not a weakened
  // Delete All. Every confirmed ID gets at most one attempt.
  for (const id of ids) {
    try {
      const result = await deleteOne(id);
      if (result.ok === true && result.deleted.length === 1 && result.deleted[0] === id &&
          result.failed.length === 0 && !result.remaining.includes(id)) {
        deleted.push(id);
      } else {
        const reason = result.failed.find(failure => failure.id === id)?.error;
        failed.push({ id, error: reason || 'Deletion was not verified. Refresh Fleet status.' });
      }
    } catch (error) {
      failed.push({ id, error: error instanceof Error ? error.message : 'Deletion was not verified. Refresh Fleet status.' });
    }
  }
  return { deleted, failed };
}
