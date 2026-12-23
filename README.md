# Bournemouth in motion

A live 3D map of buses, trains, coaches and ferries around Bournemouth, Poole and Christchurch, with departures, journeys and alerts.

Live site: https://bournemouthinmotion.uisolo.com

Run `npm install` once, then `npm start`, and open http://localhost:4173. Needs Node 20.12 or later. Tests: `npm test`.

## Settings
Copy `.env.example` to `.env`, or set the same names as environment variables on a host. All are optional when running locally.

Live trains need a free key from https://raildata.org.uk ("Live Departure Board"). If your product page shows a different address, set `NATIONAL_RAIL_URL` too, up to and including the version number. Positions are worked out from live times between stations, not train GPS. Trains ending at Bournemouth or Poole may stay on the timetable for their last stretch, because departure boards leave out arrivals.

## How busy it is
1. What the operator reports live, if anything.
2. Reports made in the app from a live bus's card.
3. Local knowledge, listed in `KNOWN` in `patterns.mjs`.
4. Otherwise a general guess for the time and type of day, labelled "Probably".

Delays seen on live buses are saved per route, direction, half hour and type of day, and shown once there are three trips. The app only learns while someone has the live map open. School holidays are BCP Council's and run to August 2028; add later ones in `patterns.mjs`.

## Alerts and privacy
Alerts and saved stops are kept in the visitor's own browser. The open page checks alerts every 30 seconds, so it has to stay open. The server has no accounts, cookies or trackers.

## Data and licence
The code is MIT licensed. The data is not mine: timetables and journeys come from [Transitous](https://transitous.org/sources/), which allows only non-commercial, open-source use, bus positions from the [Bus Open Data Service](https://www.bus-data.dft.gov.uk/), train times from National Rail, and maps from OpenFreeMap, OpenMapTiles and OpenStreetMap contributors.
