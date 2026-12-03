#pragma once
#include "ComponentUtilities.h"
#include "HydraulicFixedDisplacementPump.hpp"
#include "teaching-port-diagnostic.hpp"

// Retain the stock pump's displacement, leakage, angle and liquid operation.
// Only net transport from S to P is subject to available suction-side liquid.
class HydraulicTeachingSuctionPump : public hopsan::HydraulicFixedDisplacementPump {
    struct End {
        double *pressure, *flow, *wave, *impedance;
    };
    End suction, delivery;
    double *availableFlow, *limited;

    End end(const char *name) {
        auto port=getPort(name);
        return {getSafeNodeDataPtr(port,hopsan::NodeHydraulic::Pressure),
                getSafeNodeDataPtr(port,hopsan::NodeHydraulic::Flow),
                getSafeNodeDataPtr(port,hopsan::NodeHydraulic::WaveVariable),
                getSafeNodeDataPtr(port,hopsan::NodeHydraulic::CharImpedance)};
    }
public:
    static hopsan::Component *Creator() { return new HydraulicTeachingSuctionPump; }
    void configure() override {
        HydraulicFixedDisplacementPump::configure();
        addInputVariable("availableFlow","Available net suction flow","m^3/s",0,&availableFlow);
        addOutputVariable("limited","Suction inventory limits liquid delivery","",0,&limited);
    }
    void initialize() override {
        HydraulicFixedDisplacementPump::initialize();
        suction=end("P1");
        delivery=end("P2");
        *limited=0;
    }
    void simulateOneTimestep() override {
        HydraulicFixedDisplacementPump::simulateOneTimestep();
        if (!std::isfinite(*availableFlow) || *availableFlow<0 || !std::isfinite(*delivery.flow)) {
            stopSimulation("Invalid pump liquid supply or requested flow");
            return;
        }
        *limited=*delivery.flow>*availableFlow;
        if (!*limited) return;
        const double flow=*availableFlow;
        *suction.flow=-flow;
        *delivery.flow=flow;
        *suction.pressure=*suction.wave-*suction.impedance*flow;
        *delivery.pressure=*delivery.wave+*delivery.impedance*flow;
        HydraulicPortFault fault;
        fault.observe("P1",*suction.pressure,-flow);
        fault.observe("P2",*delivery.pressure,flow);
        fault.stop(*this);
    }
};
