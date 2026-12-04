// One resident declines for all their phones; other residents keep ringing.
function recordResidentDecline(call, userId) {
  // A push-woken client can register after the initial recipient snapshot.
  if (call.eligibleResidentIds) call.eligibleResidentIds.add(userId);
  if (!call.declinedResidents) call.declinedResidents = new Set();
  call.declinedResidents.add(userId);
  return Boolean(call.eligibleResidentIds?.size) && [...call.eligibleResidentIds]
    .every((id) => call.declinedResidents.has(id));
}
module.exports = { recordResidentDecline };