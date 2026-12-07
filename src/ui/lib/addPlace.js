// Saving one new Place into several circles. Each circle gets its own copy
// (place:create per circle, as createCircleFromConfig does), so editing one
// later leaves the others alone. One circle failing does not stop the rest;
// the caller keeps only the failed ones selected, so trying again does not
// make duplicates.
export async function addPlaceToCircles (call, circleIds, place) {
  const added = []
  const failed = []
  for (const circleId of circleIds) {
    try {
      const r = await call('place:create', { circleId, ...place })
      if (r?.ok) added.push(circleId)
      else failed.push({ circleId, error: 'Could not save place' })
    } catch (e) {
      failed.push({ circleId, error: String(e?.message ?? e) })
    }
  }
  return { added, failed }
}
