const MACHINES = ["CNC_01", "CNC_02", "PUMP_03", "CONVEYOR_04"];

const BASELINES = {
  CNC_01:   { temp:  62, vib: 2.4, rpm: 3100, current: 12.5 },
  CNC_02:   { temp:  75, vib: 1.6, rpm: 2950, current: 11.2 },
  PUMP_03:  { temp:  54, vib: 2.2, rpm: 2880, current: 10.0 },
  CONVEYOR_04: { temp: 48, vib: 1.0, rpm: 1200, current: 6.8 },
};

function rand(min, max) {
  return Math.random() * (max - min) + min;
}

function fix(value, digits = 2) {
  return parseFloat(value.toFixed(digits));
}

function generateReading(machineId, timestamp) {
  const baseline = BASELINES[machineId];
  const time = timestamp instanceof Date ? timestamp : new Date(timestamp);
  let temp = baseline.temp + rand(-1.2, 1.2);
  let vib = baseline.vib + rand(-0.07, 0.07);
  let rpm = baseline.rpm + rand(-18, 18);
  let current = baseline.current + rand(-0.3, 0.3);
  let status = "running";

  const minute = Math.floor(time.getTime() / 60000);

  if (machineId === "CNC_01") {
    // Periodic bearing wear events and gradual drift toward warning.
    if (minute % 360 < 25) {
      vib += rand(1.4, 2.8);
      temp += rand(1.5, 4.5);
      current += rand(0.25, 0.7);
    }
    if (vib > 3.6 || temp > 88) status = "warning";
    if (vib > 5.2 || temp > 104) status = "fault";
  }

  if (machineId === "CNC_02") {
    // Occasional thermal spikes with current surges.
    if (minute % 180 < 18) {
      temp += rand(5.5, 13.5);
      current += rand(0.7, 2.2);
    }
    if (temp > 96 || current > 13.5) status = "warning";
    if (temp > 112 || current > 16) status = "fault";
  }

  if (machineId === "PUMP_03") {
    // Random cavitation bursts and slow RPM decline.
    if (Math.random() < 0.035) {
      vib += rand(1.8, 4.2);
      current += rand(0.4, 1.3);
    }
    rpm -= Math.max(0, (minute / (7 * 24 * 60)) * 35 - rand(0, 6));
    if (vib > 5.1 || rpm < 2780) status = "warning";
    if (vib > 6.5 || rpm < 2720) status = "fault";
  }

  if (machineId === "CONVEYOR_04") {
    // Mostly healthy, with a few transient warnings.
    if (Math.random() < 0.008) {
      vib += rand(0.8, 1.7);
    }
    if (vib > 2.2) status = "warning";
    if (vib > 3.5) status = "fault";
  }

  temp = Math.max(20, Math.min(130, temp));
  vib = Math.max(0.1, Math.min(12, vib));
  rpm = Math.max(100, Math.min(4000, rpm));
  current = Math.max(1, Math.min(30, current));

  return {
    machine_id: machineId,
    timestamp: time.toISOString(),
    temperature_C: fix(temp),
    vibration_mm_s: fix(vib),
    rpm: fix(rpm, 0),
    current_A: fix(current),
    status,
  };
}

function generateMachineHistory(machineId) {
  const readings = [];
  const start = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  for (let i = 0; i < 7 * 24 * 60; i += 1) {
    readings.push(generateReading(machineId, new Date(start.getTime() + i * 60_000)));
  }
  return readings;
}

function generateAllHistory() {
  const history = {};
  for (const machineId of MACHINES) {
    history[machineId] = generateMachineHistory(machineId);
  }
  return history;
}

module.exports = { generateAllHistory, generateReading, MACHINES, BASELINES };