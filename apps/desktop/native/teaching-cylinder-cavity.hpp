// Liquid TLM and stroke-stop equations adapted from HydraulicCylinderC,
// Copyright 2017 Hopsan Group, Apache License, Version 2.0.
// https://www.apache.org/licenses/LICENSE-2.0
// This adapter tracks signed inventory for the original moving chambers.
#pragma once
#include "ComponentEssentials.h"
#include "teaching-port-diagnostic.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <vector>

// Each connected moving chamber supplies its provisional signed pressure and
// beta*h/V. One conservative exchange brings all inventories to equal pressure.
class HydraulicTeachingMovingJunction : public hopsan::ComponentQ {
    struct End { double *p, *q, *c, *z; };
    hopsan::Port *port;
    std::vector<End> ends;
    double initialPressure=0, acceptedPressure=0;
public:
    static hopsan::Component *Creator() { return new HydraulicTeachingMovingJunction; }
    void configure() {
        port=addPowerMultiPort("P","NodeHydraulic");
        addConstant("initialPressure","Common equilibrated starting pressure","Pa",0.0,initialPressure);
    }
    void initialize() {
        ends.clear();
        acceptedPressure=initialPressure;
        for (size_t i=0;i<port->getNumPorts();++i)
            ends.push_back({getSafeMultiPortNodeDataPtr(port,i,hopsan::NodeHydraulic::Pressure),
                            getSafeMultiPortNodeDataPtr(port,i,hopsan::NodeHydraulic::Flow),
                            getSafeMultiPortNodeDataPtr(port,i,hopsan::NodeHydraulic::WaveVariable),
                            getSafeMultiPortNodeDataPtr(port,i,hopsan::NodeHydraulic::CharImpedance)});
        for (const auto &e:ends) { *e.p=initialPressure; *e.q=0; }
    }
    void simulateOneTimestep() {
        double admittance=0, delta=0;
        if (ends.size()<2) { stopSimulation("Moving junction needs two or more chambers"); return; }
        const double base=*ends.front().c;
        for (const auto &e: ends) {
            if (!std::isfinite(*e.c) || !std::isfinite(*e.z) || *e.z<=0) {
                stopSimulation("Invalid moving junction inventory"); return;
            }
            admittance+=1 / *e.z;
            delta+=(*e.c-base) / *e.z;
        }
        const double correction=delta/admittance;
        const double signedPressure=base+correction;
        if (!std::isfinite(signedPressure)) { stopSimulation("Nonfinite moving junction pressure"); return; }
        for (const auto &e: ends) {
            *e.q=(correction-(*e.c-base)) / *e.z;
            *e.p=acceptedPressure;
        }
        acceptedPressure=std::max(0.0,signedPressure);
    }
};

class HydraulicTeachingCavityCylinder : public hopsan::ComponentC {
    struct Terminal { double *pressure, *flow, *wave, *impedance; };
    struct Chamber {
        hopsan::Port *port;
        hopsan::Port *junction;
        Terminal exchange{};
        bool shared=false;
        double *area, *dead, *cavity;
        bool tracked=false;
        double inventory=0, volume=0, pistonWave=0, leakWave=0;
        double fixedVolume=0, fixedStart=0, fixedInventory=0;
        double *fixedRate, *fixedCavity;
        std::vector<Terminal> terminals;
    };
    std::array<Chamber, 2> chambers{};
    bool stopAtFloor=false;
    hopsan::Port *shaft;
    double *stroke, *damping, *bulk, *leakage, *leakOut;
    double *position, *speed, *wave, *impedance, *mass;

    double volume(size_t side) const {
        const auto &c=chambers[side];
        const double travel=side==0 ? -*position : *stroke+*position;
        return *c.dead + *c.area*std::max(0.0, travel) + c.fixedVolume;
    }
    double liquidImpedance(const Chamber &c, double equivalentMass) const {
        const double area=*c.area;
        const double minimum=*bulk*mTimestep*mTimestep*area*area/(.1*equivalentMass);
        return (c.terminals.size()+2.0)*.5* *bulk/std::max(c.volume, minimum)*mTimestep/.9;
    }
    static double reflect(double incident, double average, double z, double flow) {
        return .1*incident + .9*(2*average-incident-2*z*flow);
    }
    void publishMechanics(const std::array<double,2> &z, double equivalentMass) {
        const double a=*chambers[0].area, b=*chambers[1].area;
        double stopWave=0, stopImpedance=0;
        const double penetration=-*position>*stroke ? *position+*stroke : -*position<0 ? *position : 0;
        if (penetration!=0) {
            const double z0=.1*equivalentMass/mTimestep;
            stopImpedance=2*z0;
            stopWave=.5*(z0*penetration/mTimestep+stopImpedance* *speed);
        }
        *wave=a*chambers[0].pistonWave-b*chambers[1].pistonWave+stopWave;
        *impedance=a*a*z[0]+b*b*z[1]+*damping+stopImpedance;
    }
public:
    static hopsan::Component *Creator() { return new HydraulicTeachingCavityCylinder; }
    void configure() {
        chambers[0].port=addPowerMultiPort("P1", "NodeHydraulic","",hopsan::Port::NotRequired);
        chambers[1].port=addPowerMultiPort("P2", "NodeHydraulic","",hopsan::Port::NotRequired);
        shaft=addPowerPort("P3", "NodeMechanic");
        addInputVariable("A_1", "Cap area", "m^2", .001, &chambers[0].area);
        addInputVariable("A_2", "Rod area", "m^2", .00065, &chambers[1].area);
        addInputVariable("V_1", "Cap dead volume", "m^3", .0003, &chambers[0].dead);
        addInputVariable("V_2", "Rod dead volume", "m^3", .0003, &chambers[1].dead);
        addInputVariable("s_l", "Stroke", "m", 1, &stroke);
        addInputVariable("B_p", "Piston viscous damping", "Ns/m", 1000, &damping);
        addInputVariable("Beta_e", "Liquid bulk modulus", "Pa", 1e9, &bulk);
        addInputVariable("c_leak", "Internal leakage coefficient", "LeakageCoefficient", 0, &leakage);
        addConstant("stopAtFloor", "Reject the first depleted chamber in liquid mode", "", false, stopAtFloor);
        addConstant("cavityAEnabled", "Track cap-side liquid shortage", "", false, chambers[0].tracked);
        addConstant("cavityBEnabled", "Track rod-side liquid shortage", "", false, chambers[1].tracked);
        addOutputVariable("cavityA", "Cap-side equivalent cavity", "m^3", 0, &chambers[0].cavity);
        addOutputVariable("cavityB", "Rod-side equivalent cavity", "m^3", 0, &chambers[1].cavity);
        addOutputVariable("q_leak", "Internal leakage flow", "m^3/s", 0, &leakOut);
        for (int i=0; i<2; ++i) {
            const hopsan::HString suffix=i?"B":"A";
            auto &c=chambers[i];
            c.junction=addPowerPort(hopsan::HString("joint")+suffix,"NodeHydraulic","",hopsan::Port::NotRequired);
            addConstant(hopsan::HString("pipeV")+suffix,"Pipe end volume at this chamber","m^3",0.0,c.fixedVolume);
            addConstant(hopsan::HString("pipeP")+suffix,"Initial pipe end pressure","Pa",0.0,c.fixedStart);
            addOutputVariable(hopsan::HString("pipeRate")+suffix,"Pipe end accumulation rate","m^3/s",0,&c.fixedRate);
            addOutputVariable(hopsan::HString("pipeCavity")+suffix,"Pipe end cavity volume","m^3",0,&c.fixedCavity);
        }
    }
    void initialize() {
        position=getSafeNodeDataPtr(shaft, hopsan::NodeMechanic::Position);
        speed=getSafeNodeDataPtr(shaft, hopsan::NodeMechanic::Velocity);
        wave=getSafeNodeDataPtr(shaft, hopsan::NodeMechanic::WaveVariable);
        impedance=getSafeNodeDataPtr(shaft, hopsan::NodeMechanic::CharImpedance);
        mass=getSafeNodeDataPtr(shaft, hopsan::NodeMechanic::EquivalentMass);
        std::array<double,2> z, pressure;
        for (size_t i=0; i<chambers.size(); ++i) {
            auto &c=chambers[i];
            const auto count=c.port->getNumPorts();
            c.shared=c.junction->isConnected();
            if ((!count && !c.shared) || !(*c.dead>0 && *c.area>0 && *bulk>0)) {
                stopSimulation("Cavity cylinder requires connected chambers and positive physical volume");
                return;
            }
            c.terminals.clear();
            for (size_t j=0; j<count; ++j)
                c.terminals.push_back({
                    getSafeMultiPortNodeDataPtr(c.port,j,hopsan::NodeHydraulic::Pressure,0),
                    getSafeMultiPortNodeDataPtr(c.port,j,hopsan::NodeHydraulic::Flow,0),
                    getSafeMultiPortNodeDataPtr(c.port,j,hopsan::NodeHydraulic::WaveVariable,0),
                    getSafeMultiPortNodeDataPtr(c.port,j,hopsan::NodeHydraulic::CharImpedance,0),
                });
            pressure[i]=getDefaultStartValue(c.shared ? c.junction : c.port, hopsan::NodeHydraulic::Pressure);
            c.volume=volume(i);
            if (c.fixedVolume>0) pressure[i]+=(c.fixedStart-pressure[i])*c.fixedVolume/c.volume;
            c.inventory=c.volume*pressure[i]/ *bulk;
            c.fixedInventory=c.fixedVolume*pressure[i]/ *bulk;
            *c.fixedRate=0;
            *c.fixedCavity=std::max(0.0,-c.fixedInventory);
            z[i]=c.tracked || c.shared ? 0 : liquidImpedance(c,1);
            *c.cavity=std::max(0.0,-(c.inventory-c.fixedInventory));
            if (c.shared) {
                c.exchange={getSafeNodeDataPtr(c.junction,hopsan::NodeHydraulic::Pressure),
                    getSafeNodeDataPtr(c.junction,hopsan::NodeHydraulic::Flow),
                    getSafeNodeDataPtr(c.junction,hopsan::NodeHydraulic::WaveVariable),
                    getSafeNodeDataPtr(c.junction,hopsan::NodeHydraulic::CharImpedance)};
                *c.exchange.wave=pressure[i]; *c.exchange.pressure=pressure[i]; *c.exchange.flow=0;
                *c.exchange.impedance=*bulk*mTimestep/c.volume;
            }
            const double q=count ? getDefaultStartValue(c.port,hopsan::NodeHydraulic::Flow)/count : 0;
            for (const auto &t : c.terminals) {
                *t.pressure=pressure[i]; *t.flow=q; *t.wave=pressure[i]+z[i]*q; *t.impedance=z[i];
            }
            c.pistonWave=pressure[i]+z[i]* *speed* *c.area*(i==0 ? 1 : -1);
        }
        const double qLeak=*leakage*(pressure[0]-pressure[1]);
        chambers[0].leakWave=pressure[0]-z[0]*qLeak;
        chambers[1].leakWave=pressure[1]+z[1]*qLeak;
        *leakOut=qLeak;
        publishMechanics(z,1);
    }
    void simulateOneTimestep() {
        const double effectiveMass=*mass>0 ? *mass : 1;
        if (!std::isfinite(*position) || !std::isfinite(*speed) ||
            (!(*mass>0) && mTime>1.5*mTimestep)) {
            stopSimulation("Invalid cavity cylinder mechanical boundary");
            return;
        }
        double oldZ=0;
        for (const auto &c: chambers) if (!c.shared) oldZ+=*c.terminals.front().impedance;
        const double qLeak=*leakage*(chambers[0].leakWave-chambers[1].leakWave)/(1+*leakage*oldZ);
        std::array<double,2> z;
        for (size_t i=0; i<chambers.size(); ++i) {
            auto &c=chambers[i];
            const double nextVolume=volume(i);
            const double leak=(i==0 ? -1 : 1)*qLeak;
            const double swept=(i==0 ? 1 : -1)* *speed* *c.area;
            double flow=leak;
            for (const auto &t : c.terminals) flow+=*t.flow;
            if (c.shared) {
                // Finish the previous exchange before accounting for external
                // flows or piston travel. The joint owns no oil of its own.
                c.inventory+=mTimestep* *c.exchange.flow;
                const double signedPressure=*bulk*c.inventory/c.volume;
                if (exhaustedOilVolume(*this,i==0?"A":"B",c.inventory,c.volume)) return;
                if (stopAtFloor && c.tracked) {
                    HydraulicPortFault fault;
                    fault.observe(i==0?"P1":"P2",signedPressure,flow,0,true);
                    if (fault.stop(*this)) return;
                }
                if(c.fixedVolume>0) {
                    const double fixed=c.inventory*c.fixedVolume/c.volume;
                    *c.fixedRate=(fixed-c.fixedInventory)/mTimestep;
                    c.fixedInventory=fixed;
                    *c.fixedCavity=std::max(0.0,-fixed);
                }
                *c.cavity=std::max(0.0,-(c.inventory-c.fixedInventory));
                const double pressure=std::max(0.0,*c.exchange.wave+*c.exchange.impedance* *c.exchange.flow);
                c.inventory+=mTimestep*flow-(nextVolume-c.volume);
                c.volume=nextVolume;
                *c.exchange.wave=*bulk*c.inventory/c.volume;
                *c.exchange.impedance=*bulk*mTimestep/c.volume;
                z[i]=0; c.pistonWave=pressure; c.leakWave=pressure;
                for (const auto &t:c.terminals) { *t.wave=pressure; *t.impedance=0; }
                continue;
            }
            if (c.tracked) c.inventory+=mTimestep*flow-(nextVolume-c.volume);
            c.volume=nextVolume;
            if (c.fixedVolume>0) {
                const double fixed=c.inventory*c.fixedVolume/c.volume;
                *c.fixedRate=(fixed-c.fixedInventory)/mTimestep;
                c.fixedInventory=fixed;
                *c.fixedCavity=std::max(0.0,-fixed);
            }
            if (std::isfinite(flow) && exhaustedOilVolume(*this, i==0 ? "A" : "B", c.inventory-c.fixedInventory, c.volume-c.fixedVolume)) return;
            if (!std::isfinite(flow) || !std::isfinite(c.inventory) || !std::isfinite(c.volume) || c.volume<=0) {
                stopSimulation("Cavity cylinder outside finite moving-chamber inventory");
                return;
            }
            z[i]=liquidImpedance(c,effectiveMass);
            const double inventoryPressure=*bulk*c.inventory/c.volume;
            const double localPressure=std::max(0.0,inventoryPressure);
            if (stopAtFloor && c.tracked) {
                HydraulicPortFault fault;
                fault.observe(i==0 ? "P1" : "P2", inventoryPressure, flow, 0, true);
                for (const auto &t : c.terminals)
                    fault.observe(i==0 ? "P1" : "P2", *t.pressure, *t.flow, 0, true);
                if (fault.stop(*this)) return;
            }
            if (c.tracked) {
                // A sealed chamber and a chamber connected to a metering edge
                // have the same continuity equation. With one external flow,
                // solve that flow against the chamber compliance. Multiple
                // branches draw from one accepted head and contribute once
                // each to the measured volume balance above.
                double head=localPressure, hydraulicImpedance=0;
                if (c.terminals.size()==1 && c.inventory>0) {
                    hydraulicImpedance=*bulk*mTimestep/c.volume;
                    head=inventoryPressure+hydraulicImpedance*(swept+leak);
                }
                for (const auto &t : c.terminals) {
                    *t.wave=head;
                    *t.impedance=hydraulicImpedance;
                }
                c.pistonWave=localPressure;
                c.leakWave=localPressure;
                z[i]=0;
                *c.cavity=std::max(0.0,-(c.inventory-c.fixedInventory));
                continue;
            }
            double average=c.pistonWave+2*z[i]*swept+c.leakWave+2*z[i]*leak;
            for (const auto &t : c.terminals) average+=*t.wave+2*z[i]* *t.flow;
            average/=c.terminals.size()+2.0;
            c.pistonWave=reflect(c.pistonWave,average,z[i],swept);
            c.leakWave=reflect(c.leakWave,average,z[i],leak);
            for (const auto &t : c.terminals) *t.wave=reflect(*t.wave,average,z[i],*t.flow);
            for (const auto &t : c.terminals) *t.impedance=z[i];
            *c.cavity=std::max(0.0,-(c.inventory-c.fixedInventory));
        }
        *leakOut=qLeak;
        publishMechanics(z,effectiveMass);
    }
};
