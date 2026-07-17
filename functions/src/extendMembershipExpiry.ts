import dayjs from 'dayjs'

// Stacks a fresh year onto the later of "now" or the current expiry, so renewing
// early never shortens a membership and renewing late never backdates it.
const extendMembershipExpiry = (currentExpiresAt?: string | null): dayjs.Dayjs => {
  const yearFromNow = dayjs().add(1, 'year')
  if (!currentExpiresAt) {
    return yearFromNow
  }
  const currentPlusOneYear = dayjs(currentExpiresAt).add(1, 'year')
  return currentPlusOneYear.isBefore(yearFromNow) ? yearFromNow : currentPlusOneYear
}

export default extendMembershipExpiry
