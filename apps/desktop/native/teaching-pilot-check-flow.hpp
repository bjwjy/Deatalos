#pragma once
#include <algorithm>
#include <cmath>

namespace teaching_pilot_check {
// Stable positive root of head = impedance*q + resistance*q².
inline double openFlow(double head, double impedance, double resistance) {
    if (head <= 0) return 0;
    return 2*head / (impedance + std::sqrt(impedance*impedance + 4*resistance*head));
}

// A -> B. The reference for the pilot piston is the actual inlet for an
// internal drain, or the independent Y port for an external drain. In a TLM
// connection pX-pRef = pilotHeadAtRest + drainImpedance*q + drainResistance*q².
inline double forwardFlow(double head, double impedance, double resistance,
                          double pilotHeadAtRest, double drainImpedance, double drainResistance,
                          double ratio, double crack) {
    if (drainImpedance == 0 && drainResistance == 0) {
        const double preload = std::max(0.0, crack - ratio*std::max(0.0, pilotHeadAtRest));
        return openFlow(head-preload, impedance, resistance);
    }
    const double passive = openFlow(head-crack, impedance, resistance);
    const double pilotHead = pilotHeadAtRest + passive*(drainImpedance + drainResistance*passive);
    if (pilotHead <= 0) return passive;
    const double full = openFlow(head, impedance, resistance);
    if (ratio*pilotHead >= crack) return full;

    // Select the first accessible force balance from the passive opening.
    // A convex residual can cross zero twice within the full-open interval.
    const double a = ratio*drainResistance - resistance;
    const double b = ratio*drainImpedance - impedance;
    const double c = head - crack + ratio*pilotHeadAtRest;
    if (passive == 0 && c <= 0) return 0;
    const auto residual = [&](double q) { return (a*q+b)*q+c; };
    double low = passive, high = full;
    if (a > 0) high = std::max(low, std::min(full, -b/(2*a)));
    if (residual(high) > 0) return full;
    for (int i=0; i<52; ++i) {
        const double q = (low+high)*.5;
        if (residual(q) > 0) low=q; else high=q;
    }
    return (low+high)*.5;
}
}
