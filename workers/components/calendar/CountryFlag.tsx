import {
  AE, AR, AT, AU, AZ, BE, BH, BR, CA, CN, DE, ES, FR, GB, HU, IT, JP, MC,
  MX, MY, NL, PT, QA, RU, SA, SG, TR, US, ZA,
} from "country-flag-icons/react/3x2";

// Explicit imports keep the flag set scoped to Stint's circuit library.
const countries: Record<string, typeof IT> = {
  AE, AR, AT, AU, AZ, BE, BH, BR, CA, CN, DE, ES, FR, GB, HU, IT, JP, MC,
  MX, MY, NL, PT, QA, RU, SA, SG, TR, US, ZA,
};

export function CountryFlag({ code }: { code: string }) {
  const Flag = countries[code];
  return Flag ? <Flag aria-hidden="true" width="21" height="14" /> : null;
}
