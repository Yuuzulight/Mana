/**
 * Tracks which machine currently owns Mana's spoken output ("one voice at a time")
 * so the main desktop and paired satellite launchers do not speak simultaneously.
 */
function createActiveVoiceDevice({ onSwitch } = {}) {
  let active = null;

  function cloneState(entry) {
    return entry ? { ...entry } : null;
  }

  function getActive() {
    return cloneState(active);
  }

  function getTargetDeviceId() {
    return active ? active.deviceId : null;
  }

  function claim({ deviceId, deviceName = "", deviceType = "satellite", source = "voice" } = {}) {
    const cleanId = typeof deviceId === "string" ? deviceId.trim() : "";
    if (!cleanId) {
      throw new Error("deviceId is required");
    }
    const previous = cloneState(active);
    const changed = !previous || previous.deviceId !== cleanId;
    active = {
      deviceId: cleanId,
      deviceName: typeof deviceName === "string" ? deviceName.trim().slice(0, 128) : "",
      deviceType: typeof deviceType === "string" && deviceType.trim() ? deviceType.trim().slice(0, 32) : "satellite",
      source: typeof source === "string" && source.trim() ? source.trim().slice(0, 32) : "voice",
      claimedAt: new Date().toISOString(),
    };
    const current = cloneState(active);
    if (previous && previous.deviceId !== current.deviceId && typeof onSwitch === "function") {
      try {
        onSwitch({ previous, current });
      } catch (err) {
        console.warn("[ActiveVoiceDevice] onSwitch callback failed:", err?.message || err);
      }
    }
    return { active: current, previous, changed };
  }

  function release(deviceId = null) {
    if (!active) {
      return { released: false, previous: null };
    }
    if (deviceId && active.deviceId !== deviceId) {
      return { released: false, previous: cloneState(active) };
    }
    const previous = cloneState(active);
    active = null;
    return { released: true, previous };
  }

  function clearIfDevice(deviceId) {
    if (!deviceId || !active || active.deviceId !== deviceId) {
      return false;
    }
    active = null;
    return true;
  }

  return {
    getActive,
    getTargetDeviceId,
    claim,
    release,
    clearIfDevice,
  };
}

module.exports = {
  createActiveVoiceDevice,
};
