#pragma once
#include <array>
#include <cmath>
#include <cstddef>

// Substep-local C/Z values. Storage consumes the accepted Q flow on its next
// update. Never write corrected wave variables or impedance into shared nodes.
template<std::size_t N>
struct ValveBoundary {
    std::array<double,N> wave{}, impedance{};
    ValveBoundary(const std::array<double*,N>& c, const std::array<double*,N>& z, int count) {
        for (int i=0; i<count; ++i) { wave[i]=*c[i]; impedance[i]=*z[i]; }
    }
    double pressure(int i, double flow) const { return wave[i]+impedance[i]*flow; }
    bool release(int mask, const std::array<double,N>& flow, int count, int movingPorts=0) {
        bool changed=false;
        for (int i=0; i<count; ++i) {
            const double p=pressure(i,flow[i]);
            if (!std::isfinite(p) || !std::isfinite(flow[i]) || impedance[i]<0) return false;
        }
        for (int i=0; i<count; ++i) {
            if ((mask & (1<<i)) && (flow[i]!=0 || (movingPorts & (1<<i))) && pressure(i,flow[i])<0) {
                wave[i]=0;
                impedance[i]=0;
                changed=true;
            }
        }
        return changed;
    }
};
