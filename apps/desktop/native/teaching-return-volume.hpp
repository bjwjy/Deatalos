#pragma once
#include "ComponentEssentials.h"
#include "teaching-port-diagnostic.hpp"
#include <algorithm>
#include <cmath>
#include <vector>
// Finite half-pipe draining through a linear resistance to a prescribed pressure.
// The external ports supply the measured inflow over the preceding interval.
// Integrate the stiff pipe outflow implicitly at the new common pressure.
class HydraulicTeachingReturnVolume : public hopsan::ComponentC {
    hopsan::Port *external, *pipe;
    struct External { double *flow, *wave; };
    std::vector<External> branches;
    double *pipeWave;
    double volume, bulk, conductance, boundary, initial;
    double inventory;
    double *cavity;
    bool stopAtFloor, supplyPump;
    double *availableFlow;

    void publish(double pressure) {
        *cavity = std::max(0.0, -inventory);
        for (const auto &branch : branches) *branch.wave = pressure;
        *pipeWave = pressure;
    }
public:
    static hopsan::Component *Creator() { return new HydraulicTeachingReturnVolume; }
    void configure() {
        external = addPowerMultiPort("P1", "NodeHydraulic");
        pipe = addPowerPort("Pipe", "NodeHydraulic");
        addConstant("V", "Half-pipe volume", "m^3", 1e-4, volume);
        addConstant("bulk", "Oil bulk modulus", "Pa", 1e9, bulk);
        addConstant("G", "Pipe conductance", "m^3/(s Pa)", 1e-6, conductance);
        addConstant("boundary", "Prescribed opposite end pressure", "Pa", 1e5, boundary);
        addConstant("initial", "Initial free end pressure", "Pa", 1e5, initial);
        addConstant("supplyPump","A single pump draws from this inventory","",false,supplyPump);
        addOutputVariable("availableFlow","Liquid available to pump this substep","m^3/s",0,&availableFlow);
        addConstant("stopAtFloor", "Report the liquid pressure floor", "", false, stopAtFloor);
        addOutputVariable("cavity", "Equivalent cavity volume", "m^3", 0, &cavity);
    }
    void initialize() {
        if (!(volume > 0 && bulk > 0 && conductance > 0) ||
            !std::isfinite(boundary) || !std::isfinite(initial)) {
            stopSimulation("Invalid terminated pipe storage or pressure");
            return;
        }
        branches.clear();
        for (size_t i=0; i<external->getNumPorts(); ++i) {
            branches.push_back({getSafeMultiPortNodeDataPtr(external,i,hopsan::NodeHydraulic::Flow),
                                getSafeMultiPortNodeDataPtr(external,i,hopsan::NodeHydraulic::WaveVariable)});
            *getSafeMultiPortNodeDataPtr(external,i,hopsan::NodeHydraulic::CharImpedance)=0;
        }
        pipeWave = getSafeNodeDataPtr(pipe, hopsan::NodeHydraulic::WaveVariable);
        *getSafeNodeDataPtr(pipe, hopsan::NodeHydraulic::CharImpedance) = 0;
        inventory = initial * (volume / bulk);
        publishPumpSupply(supplyPump,inventory,volume,mTimestep,*availableFlow);
        publish(initial);
    }
    void simulateOneTimestep() {
        double inflow=0;
        for (const auto &branch : branches) inflow+=*branch.flow;
        const double compliance = volume / bulk;
        const double available = inventory + mTimestep * (inflow + conductance * boundary);
        const double pressure = std::max(0.0, available) / (compliance + mTimestep * conductance);
        inventory = available < 0 ? available : compliance * pressure;
        HydraulicPortFault fault;
        fault.observe("P1", stopAtFloor && available <= 0 ? available / compliance : pressure,
                      inflow, available, stopAtFloor);
        if (fault.stop(*this)) return;
        if (!publishPumpSupply(supplyPump,inventory,volume,mTimestep,*availableFlow) &&
            exhaustedOilVolume(*this, "H", inventory, volume)) return;
        publish(pressure);
    }
};

