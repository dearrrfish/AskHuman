final: _prev: {
  askhuman = final.callPackage ./package.nix { };
  askhuman-relay = final.callPackage ./relay.nix { };
}
