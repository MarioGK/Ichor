/** Some Linux date implementations drop leading zeroes in a width-limited
 * fraction. Read all nine digits, then truncate the full epoch to milliseconds. */
export const workerMilliseconds = "$(( $(date +%s%N) / 1000000 ))"
