#pragma once
#include "ComponentEssentials.h"
#include "teaching-port-diagnostic.hpp"
#include <algorithm>
#include <array>
#include <cmath>

// Quasistatic load shuttle v0.1.0. The actual inlet pressures determine the
// shared seat opening fraction. Both paths are forward only, with no storage.
class HydraulicTeachingShuttle : public hopsan::ComponentQ {
    const bool requireBoth;
    std::array<hopsan::Port*,3> ports{};
    std::array<double*,3> p{}, q{}, c{}, z{};
    std::array<double,2> lineR{};
    std::array<hopsan::Port*,2> faces{};
    std::array<double*,2> faceP{}, faceQ{};
    double *maximumArea, *coefficient, *density, *transition;
    double *minimumInlet=nullptr, *activationBand=nullptr;
    struct State { double qa, qb, pa, pb, pc; };

    static double inflow(double dc, double impedance, double k) {
        if (dc <= 0 || k <= 0) return 0;
        return 2*k*dc / (k*impedance + std::sqrt(k*k*impedance*impedance + 4*dc));
    }
    State atFraction(double f, double opening) const {
        const double k = *coefficient * *maximumArea * opening * std::sqrt(2 / *density);
        const double ca = *c[0], cb = *c[1], cc = *c[2];
        const double za = *z[0]+lineR[0], zb = *z[1]+lineR[1];
        double low = cc, high = std::max(cc, std::max(ca, cb));
        if (*z[2] > 0) {
            for (int i=0; i<36; ++i) {
                const double pc = (low + high) / 2;
                const double sum = inflow(ca-pc,za,f*k) + inflow(cb-pc,zb,(1-f)*k);
                if (pc < cc + *z[2]*sum) low = pc;
                else high = pc;
            }
        } else high = cc;
        const double pc = (low+high)/2;
        const double qa = inflow(ca-pc,za,f*k), qb = inflow(cb-pc,zb,(1-f)*k);
        return {qa, qb, ca-za*qa, cb-zb*qb, cc+*z[2]*(qa+qb)};
    }
    State select(double opening) const {
        State state=atFraction(1,opening);
        if (state.pa-state.pb >= *transition) return state;
        state=atFraction(0,opening);
        if (state.pa-state.pb <= -*transition) return state;
        double low=0, high=1;
        for (int i=0; i<30; ++i) {
            const double f=(low+high)/2;
            state=atFraction(f,opening);
            if ((2*f-1)* *transition < state.pa-state.pb) low=f;
            else high=f;
        }
        return state;
    }
    State enabledFlow() const {
        if (std::min(*c[0],*c[1]) <= *minimumInlet)
            return {0,0,*c[0],*c[1],*c[2]};
        State state=select(1);
        if (std::min(state.pa,state.pb) >= *minimumInlet + *activationBand) return state;
        // Close the loop on loaded inlet pressure, rather than switching on a
        // stale or unloaded signal. Increasing opening lowers inlet pressure.
        double low=0, high=1;
        for (int i=0; i<28; ++i) {
            const double opening=(low+high)/2;
            state=select(opening);
            const double signal=std::min(state.pa,state.pb)-*minimumInlet;
            if (opening * *activationBand < signal) low=opening;
            else high=opening;
        }
        return state;
    }
public:
    explicit HydraulicTeachingShuttle(bool both) : requireBoth(both) {}
    static hopsan::Component *Creator() { return new HydraulicTeachingShuttle(false); }
    static hopsan::Component *TwoPressure() { return new HydraulicTeachingShuttle(true); }
    void configure() {
        ports[0]=addPowerPort("A", "NodeHydraulic");
        ports[1]=addPowerPort("B", "NodeHydraulic");
        ports[2]=addPowerPort("C", "NodeHydraulic");
        for (int i=0; i<2; ++i) {
            addConstant(i ? "lineRB" : "lineRA", "Series inlet pipe resistance", "Pa s/m^3", 0.0, lineR[i]);
            faces[i]=addPowerPort(i ? "FaceB" : "FaceA", "NodeHydraulic", "", hopsan::Port::NotRequired);
        }
        addInputVariable("area", "Total open seat area", "m^2", 1e-5, &maximumArea);
        addInputVariable("Cq", "Discharge coefficient", "", .67, &coefficient);
        addInputVariable("rho", "Oil density", "kg/m^3", 870, &density);
        addInputVariable("transition", "Inlet differential for full selection", "Pa", 1000, &transition);
        if (requireBoth) {
            addInputVariable("minimumInlet", "Absolute inlet enable pressure", "Pa", 1.5e5, &minimumInlet);
            addInputVariable("activationBand", "Pressure rise for full enable", "Pa", 5e4, &activationBand);
        }
    }
    void initialize() {
        for (int i=0; i<2; ++i) {
            faceP[i]=getSafeNodeDataPtr(faces[i],hopsan::NodeHydraulic::Pressure);
            faceQ[i]=getSafeNodeDataPtr(faces[i],hopsan::NodeHydraulic::Flow);
        }
        for (int i=0; i<3; ++i) {
            p[i]=getSafeNodeDataPtr(ports[i],hopsan::NodeHydraulic::Pressure);
            q[i]=getSafeNodeDataPtr(ports[i],hopsan::NodeHydraulic::Flow);
            c[i]=getSafeNodeDataPtr(ports[i],hopsan::NodeHydraulic::WaveVariable);
            z[i]=getSafeNodeDataPtr(ports[i],hopsan::NodeHydraulic::CharImpedance);
        }
        simulateOneTimestep();
    }
    void simulateOneTimestep() {
        if (!(*maximumArea > 0 && *density > 0 && *coefficient > 0 && *transition > 0) ||
            (requireBoth && !(*minimumInlet >= 0 && *activationBand > 0))) {
            stopSimulation("Invalid shuttle parameters"); return;
        }
        for (int i=0; i<3; ++i) {
            if (!std::isfinite(*c[i]) || !std::isfinite(*z[i]) || *z[i]<0) {
                stopSimulation("Invalid shuttle TLM boundary"); return;
            }
        }
        const State s=requireBoth ? enabledFlow() : select(1);
        HydraulicPortFault fault;
        fault.observe(lineR[0] ? "FaceA" : "A", s.pa, -s.qa);
        fault.observe(lineR[1] ? "FaceB" : "B", s.pb, -s.qb);
        fault.observe("C", s.pc, s.qa+s.qb);
        if (fault.stop(*this)) return;
        *q[0]=-s.qa; *q[1]=-s.qb; *q[2]=s.qa+s.qb;
        *p[2]=s.pc;
        for (int i=0; i<2; ++i) {
            *p[i]=*c[i]+*z[i]* *q[i];
            *faceP[i]=i ? s.pb : s.pa;
            *faceQ[i]=*q[i];
        }
    }
};
