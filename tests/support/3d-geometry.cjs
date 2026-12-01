"use strict";

require("../../app/lazy.js");
for (const file of WaffleLazy.files(["WaffleResolvedGeometry"])) require("../../app/" + file);
