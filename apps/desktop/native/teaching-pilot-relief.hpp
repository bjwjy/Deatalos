// HydraulicWorkbench E35: internally piloted, internally drained two-stage
// quasi-static teaching valve. No pilot chamber compressibility or spool inertia.
// Main opening follows a force balance; the feed restriction and pilot stage
// carry a real, conserved pilot flow. This is not a vendor-calibrated DB model.
#include "ComponentEssentials.h"
#include "teaching-port-diagnostic.hpp"
#include <cmath>

class HydraulicTeachingPilotRelief : public hopsan::ComponentQ {
    hopsan::Port *p1, *p2;
    double *pressure1, *pressure2, *flow1, *flow2, *wave1, *wave2, *z1, *z2;
    double *setting, *feedArea, *pilotArea, *coefficient, *density;
    double *diameter, *stiffness, *preload, *maximumTravel;

    double flowAboveCracking(double excess) const {
        if (excess <= 0) return 0;
        // Solve for the feed restriction's pressure drop directly. Subtracting
        // chamber pressure from dp loses this drop near the cracking point.
        const double af2 = *feedArea * *feedArea;
        const double ap2 = *pilotArea * *pilotArea;
        const double feedDrop = excess * (ap2 / (af2 + ap2));
        const double pilot = *coefficient * *feedArea * std::sqrt(2 * feedDrop / *density);
        const double forceArea = 3.141592653589793 * *diameter * *diameter / 4;
        const double lift = std::fmin(*maximumTravel,
            std::fmax(0.0, (forceArea * feedDrop - *preload) / *stiffness));
        const double mainArea = 3.141592653589793 * *diameter * lift;
        return pilot + *coefficient * mainArea * std::sqrt(2 * (*setting + excess) / *density);
    }
public:
    static hopsan::Component *Creator() { return new HydraulicTeachingPilotRelief(); }
    void configure() {
        p1 = addPowerPort("P1", "NodeHydraulic");
        p2 = addPowerPort("P2", "NodeHydraulic");
        addInputVariable("setting", "Pilot cracking differential relative to T", "Pa", 3e6, &setting);
        addInputVariable("feedArea", "Pilot feed restriction area", "m^2", 1e-7, &feedArea);
        addInputVariable("pilotArea", "Equivalent pilot relief opening", "m^2", 2e-7, &pilotArea);
        addInputVariable("Cq", "Discharge coefficient", "", .67, &coefficient);
        addInputVariable("rho", "Oil density", "kg/m^3", 870, &density);
        addInputVariable("diameter", "Main spool diameter", "m", .01, &diameter);
        addInputVariable("stiffness", "Main spring stiffness", "N/m", 20000, &stiffness);
        addInputVariable("preload", "Main spring preload force", "N", 2, &preload);
        addInputVariable("maximumTravel", "Maximum main spool lift", "m", .0003, &maximumTravel);
    }
    void initialize() {
        pressure1 = getSafeNodeDataPtr(p1, hopsan::NodeHydraulic::Pressure);
        pressure2 = getSafeNodeDataPtr(p2, hopsan::NodeHydraulic::Pressure);
        flow1 = getSafeNodeDataPtr(p1, hopsan::NodeHydraulic::Flow);
        flow2 = getSafeNodeDataPtr(p2, hopsan::NodeHydraulic::Flow);
        wave1 = getSafeNodeDataPtr(p1, hopsan::NodeHydraulic::WaveVariable);
        wave2 = getSafeNodeDataPtr(p2, hopsan::NodeHydraulic::WaveVariable);
        z1 = getSafeNodeDataPtr(p1, hopsan::NodeHydraulic::CharImpedance);
        z2 = getSafeNodeDataPtr(p2, hopsan::NodeHydraulic::CharImpedance);
        if (!(*setting > 0 && *feedArea > 0 && *pilotArea > 0 && *density > 0
              && *coefficient > 0 && *diameter > 0 && *stiffness > 0
              && *preload >= 0 && *maximumTravel > 0)) {
            stopSimulation("Invalid pilot relief parameters"); return;
        }
        simulateOneTimestep();
    }
    void simulateOneTimestep() {
        const double dc = *wave1 - *wave2;
        const double impedance = *z1 + *z2;
        const double available = std::fmax(0.0, dc - *setting);
        double low = 0, high = available;
        // Local constitutive root only. Hopsan retains ownership of the network.
        for (int i=0; i<60 && impedance>0 && high>low; ++i) {
            const double excess = (low + high) / 2;
            if (excess + impedance * flowAboveCracking(excess) > available) high = excess;
            else low = excess;
        }
        const double q = flowAboveCracking(impedance==0 ? available : (low+high)/2);
        const double a = *wave1 - *z1*q, b = *wave2 + *z2*q;
        HydraulicPortFault fault;
        fault.observe("P1", a, -q);
        fault.observe("P2", b, q);
        if (fault.stop(*this)) return;
        *flow1 = -q; *flow2 = q; *pressure1 = a; *pressure2 = b;
    }
};
