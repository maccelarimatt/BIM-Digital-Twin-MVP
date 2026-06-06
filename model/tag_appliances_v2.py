# tag_appliances_v2.py
# Tags the four appliance meshes with Pset_BidvestDigitalTwin, then VERIFIES
# the tags by reading them back, then SAVES the IFC project itself.
# Run inside Blender's Scripting tab with the IFC project open in Bonsai.
# Safe to re-run: reuses an existing Pset instead of duplicating it.

import bpy
import bonsai.tool as tool
import ifcopenshell.api
import ifcopenshell.util.element
from bonsai.bim.ifc import IfcStore

PSET_NAME = "Pset_BidvestDigitalTwin"

MAPPING = {
    "Clothes_Dryer": {
        "id": "load_washing_machine",
        "type": "load",
        "name": "Washing Machine",
        "spaceId": "space_bathroom",
        "loadType": "kitchen_appliance",
        "parentCircuitId": "circuit_washing_machine",
        "rated_power_w": 2200,
        "criticality": "standard",
    },
    "Kitchen_Fridge": {
        "id": "load_fridge",
        "type": "load",
        "name": "Fridge",
        "spaceId": "space_main",
        "loadType": "kitchen_appliance",
        "parentCircuitId": "circuit_essential",
        "rated_power_w": 150,
        "criticality": "important",
    },
    "Kitchen_Oven_Large": {
        "id": "load_oven",
        "type": "load",
        "name": "Oven",
        "spaceId": "space_main",
        "loadType": "kitchen_appliance",
        "parentCircuitId": "circuit_kitchen_power",
        "rated_power_w": 3000,
        "criticality": "standard",
    },
    "WaterTank_Floor": {
        "id": "load_geyser",
        "type": "load",
        "name": "Geyser",
        "spaceId": "space_bathroom",
        "loadType": "water_heating",
        "parentCircuitId": "circuit_geyser",
        "rated_power_w": 3000,
        "criticality": "standard",
    },
}


def find_existing_pset(element, name):
    """Return the IfcPropertySet entity of the given name, or None."""
    for rel in getattr(element, "IsDefinedBy", None) or []:
        if rel.is_a("IfcRelDefinesByProperties"):
            definition = rel.RelatingPropertyDefinition
            if definition.is_a("IfcPropertySet") and definition.Name == name:
                return definition
    return None


def main():
    model = tool.Ifc.get()
    if model is None:
        print("ERROR: no IFC project is loaded in Bonsai.")
        return

    tagged = []
    for obj_name, props in MAPPING.items():
        obj = bpy.data.objects.get(obj_name)
        if obj is None:
            print(f"SKIP: no Blender object named '{obj_name}'.")
            continue
        element = tool.Ifc.get_entity(obj)
        if element is None:
            print(f"SKIP: '{obj_name}' is not an IFC element (assign its class first).")
            continue
        pset = find_existing_pset(element, PSET_NAME)
        if pset is None:
            pset = ifcopenshell.api.pset.add_pset(model, product=element, name=PSET_NAME)
        ifcopenshell.api.pset.edit_pset(model, pset=pset, properties=props)
        tagged.append((obj_name, element))

    # Verify: read the properties back out of the model.
    print("\n--- VERIFICATION (read back from the model) ---")
    for obj_name, element in tagged:
        psets = ifcopenshell.util.element.get_psets(element)
        got = psets.get(PSET_NAME, {})
        print(f"  {obj_name:20s} id={got.get('id')}  rated_power_w={got.get('rated_power_w')}")

    # Save the project so the tags persist on disk.
    path = IfcStore.path
    if path:
        bpy.ops.bim.save_project(filepath=path, should_save_as=False, use_relative_path=False)
        print(f"\nSAVED to: {path}")
    else:
        print("\nNOT saved automatically (no project path found). Use File > Save IFC Project.")


main()
