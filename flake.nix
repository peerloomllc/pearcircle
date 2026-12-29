{
  description = "PearCircle watcher: see your circles' map on a computer";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  # The package is the released .deb (watch-desktop/nixos/pearcircle-watch.nix).
  # scripts/release.sh sets its version and hash on every release that builds
  # the watcher, so following this flake picks up new versions.
  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      packages.${system} = {
        pearcircle-watch = pkgs.callPackage ./watch-desktop/nixos/pearcircle-watch.nix { };
        default = self.packages.${system}.pearcircle-watch;
      };
      overlays.default = final: prev: {
        pearcircle-watch = final.callPackage ./watch-desktop/nixos/pearcircle-watch.nix { };
      };
    };
}
