import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allocateTownServices } from '../dist/town-service-coverage.js';
import { planTownMoveIns, townState } from '../dist/town.js';

const point = (east) => ({ east, north: 0 });
const townBuilding = (kind, site) => ({ buildingId: site ?? kind, kind, site, builtAt: '2026-01-01T00:00:00Z' });

test('geographic town applies radius, road access, staffing and tier without changing legacy saves', () => {
  const now = new Date('2026-01-01T01:00:00Z');
  const clinic = { ...townBuilding('clinic', 'healthcare:1'), tier: 2, assignedStaff: 1 };
  const buildings = [townBuilding('road'), townBuilding('bridge', 'infrastructure:8'),
    townBuilding('cottage', 'residential:1'), townBuilding('cottage', 'residential:2'),
    townBuilding('cottage', 'residential:6'), clinic];
  const positions = new Map([['healthcare:1', point(0)], ['residential:1', point(-450)],
    ['residential:2', point(-451)], ['residential:6', point(120)]]);
  const state = townState(buildings, now, false, {}, {}, positions);
  assert.equal(state.capacities.health, 14);
  assert.equal(state.served.health, 6);
  assert.deepEqual(state.networks.districts[0].services.health, { demand: 6, supplied: 3, shortfall: 3 });
  assert.deepEqual(state.networks.districts[1].services.health, { demand: 3, supplied: 3, shortfall: 0 });
  const disconnected = townState(buildings, now, false, {}, { 'east:road': false }, positions);
  assert.equal(disconnected.served.health, 3);
  assert.equal(disconnected.geographicServices.homes.find(({ site, kind }) => site === 'residential:6' && kind === 'health').supplied, 0);
  assert.equal(townState(buildings, now).served.health, 9);
});

test('overlapping ranges reassign capacity without dropping west-district priority', () => {
  const homes = [
    { site: 'west', district: 'west', residents: 1, connected: true, point: point(0) },
    { site: 'east', district: 'east', residents: 2, connected: true, point: point(100) },
  ];
  const sole = { kind: 'jobs', capacity: 1, radius: 100, point: point(0) };
  let allocation = allocateTownServices(homes, [sole]);
  assert.equal(allocation.districts.west.jobs, 1);
  assert.equal(allocation.districts.east.jobs, 0);
  allocation = allocateTownServices(homes, [sole, { ...sole, point: point(-90) }]);
  assert.equal(allocation.districts.west.jobs, 1);
  assert.equal(allocation.districts.east.jobs, 1);
});

test('mapped move-ins require reachable capacity for the full cohort', () => {
  const now = new Date('2026-01-01T01:00:00Z');
  const near = { ...townBuilding('rowhouse', 'residential:2'), moveInAt: null };
  const far = { ...townBuilding('rowhouse', 'residential:3'), moveInAt: null };
  const buildings = [townBuilding('road'), townBuilding('cottage', 'residential:1'),
    near, far, townBuilding('utility_hub'), townBuilding('waste_center'),
    townBuilding('hospital', 'healthcare:1'), townBuilding('college', 'education:1'),
    townBuilding('logistics_yard', 'industrial:1')];
  const positions = new Map([
    ['residential:1', point(-10)], ['residential:2', point(-20)], ['residential:3', point(-1400)],
    ['healthcare:1', point(0)], ['education:1', point(0)], ['industrial:1', point(0)],
  ]);
  function plan(sites) {
    const town = townState(buildings, now, false, {}, {}, sites);
    return planTownMoveIns(buildings, now, false, {}, town, sites);
  }
  assert.deepEqual([...plan(positions).moving], [near.buildingId]);
  assert.deepEqual(plan(positions).coverageBlockers, [
    { site: far.site, services: ['education', 'health', 'jobs'] },
  ]);
  positions.set(far.site, point(-30));
  assert.deepEqual([...plan(positions).moving], [near.buildingId]);
  assert.deepEqual(plan(positions).coverageBlockers, [
    { site: far.site, services: ['health', 'jobs'] },
  ]);
  assert.deepEqual([...plan(undefined).moving], [near.buildingId, far.buildingId]);
});
