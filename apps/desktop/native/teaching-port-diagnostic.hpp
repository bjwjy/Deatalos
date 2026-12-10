#pragma once
#include "ComponentEssentials.h"
#include "hydraulic-stop-record.hpp"
#include <cmath>
#include <iomanip>
#include <sstream>
#include <limits>
#include <algorithm>

// Inventory is relative to liquid at the pressure floor. At -capacity
// all usable liquid is gone. Only a coupled pump can honor this boundary.
inline bool publishPumpSupply(bool coupled, double &inventory,
                              double capacity, double timestep, double &supply) {
    if (coupled && inventory >= -capacity - 8*std::numeric_limits<double>::epsilon()*capacity &&
        std::isfinite(inventory)) {
        inventory=std::max(-capacity, inventory);
        supply=(capacity+inventory)/timestep;
        return true;
    }
    supply=0;
    return false;
}

inline void stopAtHydraulicPort(hopsan::Component &component, const char *port, const char *reason,
                                double value, double capacityM3 = 0) {
    HydraulicStopRecord record;
    record.component = component.getName().c_str();
    record.timeS = component.getTime();
    record.port = port;
    record.reason = reason;
    record.value = value;
    record.capacityM3 = capacityM3;
    component.addInfoMessage("Hydraulic port outside model domain", record.tag().c_str());
    component.stopSimulation();
}

inline bool exhaustedOilVolume(hopsan::Component &component, const char *port, double inventory, double capacity) {
    if (!std::isfinite(inventory) || !std::isfinite(capacity) || capacity <= 0 || inventory > -capacity) return false;
    stopAtHydraulicPort(component, port, "exhausted", -inventory, capacity);
    return true;
}

// Non-finite results take precedence over recoverable pressure-floor faults.
class HydraulicPortFault {
    enum Severity { Valid, BelowFloor, Nonfinite };
    Severity severity = Valid;
    const char *port = nullptr; // Literal or immutable Hopsan port name.
    double pressure = 0;
public:
    void observe(const char *name, double p, double q, double dp = 0, bool positiveOnly = false) {
        const Severity fault = !std::isfinite(p) || !std::isfinite(q) || !std::isfinite(dp) ? Nonfinite
            : (p < -1e-5 || (positiveOnly && p <= 0)) ? BelowFloor : Valid;
        if (fault <= severity) return;
        severity = fault;
        port = name;
        pressure = p;
    }
    template<class T> bool stop(T &component, bool trialFloor = false) const {
        if (severity == Valid || (severity == BelowFloor && trialFloor)) return false;
        const char *reason = severity == BelowFloor ? "below_floor" : "nonfinite";
        stopAtHydraulicPort(component, port, reason, pressure);
        return true;
    }
};
