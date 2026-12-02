import { randomInt } from 'crypto'

// Letters and digits that are hard to mix up: no I, O, 0 or 1 (32 characters)
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

const REQUEST_NUMBER = /^\d{4}-[A-HJ-NP-Z2-9]{4}$/

//@desc    A request number such as 2026-K7M2: the year, then four characters that are easy to read out on the phone
export const generateRequestNumber = (year: number = new Date().getFullYear()) => {
  let suffix = ''

  for(let i = 0; i < 4; i++) {
    suffix += ALPHABET[randomInt(ALPHABET.length)]
  }

  return `${ year }-${ suffix }`
}

//@desc    Trim and upper-case what the person typed or pasted, so 2026-k7m2 matches 2026-K7M2
export const normalizeRequestNumber = (value: string) => value.trim().toUpperCase()

export const isRequestNumber = (value: string) => REQUEST_NUMBER.test(normalizeRequestNumber(value))
