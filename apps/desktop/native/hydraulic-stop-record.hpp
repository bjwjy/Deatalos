#pragma once
#include <cmath>
#include <iomanip>
#include <sstream>
#include <string>

// Hopsan preserves a component's message tag separately from its display text.
// Only this versioned tag carries port faults from the component DLL to the host.
struct HydraulicStopRecord {
    std::string component, port, reason;
    double timeS = 0, value = 0, capacityM3 = 0;

    static const char *prefix() { return "Deatalos.PortStop.v1 "; }

    std::string tag() const {
        std::ostringstream out;
        out << prefix() << component << ' ' << std::setprecision(17) << timeS << ' ' << port << ' ' << reason;
        if (reason != "nonfinite") out << ' ' << value;
        if (reason == "exhausted") out << ' ' << capacityM3;
        return out.str();
    }

    bool decode(const std::string &tag) {
        const std::string header = prefix();
        if (tag.size() > 1024 || tag.compare(0, header.size(), header) != 0) return false;
        std::istringstream in(tag.substr(header.size()));
        if (!(in >> component >> timeS >> port >> reason) || !std::isfinite(timeS) || timeS < 0) return false;
        if (reason == "below_floor") {
            if (!(in >> value) || !std::isfinite(value) || value > 0) return false;
        } else if (reason == "exhausted") {
            if (!(in >> value >> capacityM3) || !std::isfinite(value) || !std::isfinite(capacityM3) ||
                capacityM3 <= 0 || value < capacityM3) return false;
        } else if (reason != "nonfinite") return false;
        std::string extra;
        return !(in >> extra);
    }
};
