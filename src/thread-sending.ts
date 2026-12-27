/** A resumed turn may still look quiet until its send is acknowledged. */
export const sending = new Map<string, Promise<unknown>>()
